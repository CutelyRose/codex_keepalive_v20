import { randomUUID } from 'node:crypto';
import { beijingDay, runBrowserAccount } from './checkin-browser.mjs';

const problem = (status, message) => Object.assign(new Error(message), { status });

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\0]/.test(value)) throw problem(400, `${label} 必须为 1–${max} 字符`);
  return value.trim();
}

function config(input, previous) {
  const name = text(input.name ?? previous?.name, '账号名称', 40);
  const username = text(input.username ?? previous?.username, '用户名／邮箱', 200);
  const password = input.password === undefined || input.password === '' ? previous?.password : input.password;
  if (typeof password !== 'string' || !password || password.length > 1024) throw problem(400, '请填写账号密码（最多 1024 字符）');
  let baseUrl;
  try {
    const url = new URL(input.baseUrl ?? previous?.baseUrl ?? 'https://anyrouter.top');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
    baseUrl = url.origin;
  } catch { throw problem(400, '站点地址必须是完整的 HTTP(S) 根地址，例如 https://anyrouter.top'); }
  const autoCheckin = input.autoCheckin ?? previous?.autoCheckin ?? true;
  if (typeof autoCheckin !== 'boolean') throw problem(400, '自动签到开关无效');
  const checkinTime = input.checkinTime ?? previous?.checkinTime ?? '08:00';
  if (typeof checkinTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(checkinTime)) throw problem(400, '签到时间须为 HH:mm（北京时间）');
  return { name, username, password, baseUrl, autoCheckin, checkinTime };
}

export function nextCheckinAt(at, time, checkedDay) {
  let next = Date.parse(`${beijingDay(at)}T${time}:00+08:00`);
  if (next <= at || checkedDay === beijingDay(at)) next += 86400_000;
  return next;
}

/** SQLite-backed queue; account jobs stay independent from model keepalive tasks. */
export class CheckinService {
  constructor(db, { now = Date.now, runner = runBrowserAccount } = {}) {
    this.db = db; this.now = now; this.runner = runner;
    this.active = new Map(); this.pending = new Map(); this.closing = false;
    db.exec('CREATE TABLE IF NOT EXISTS checkin_accounts (id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
    this.write = db.prepare('INSERT INTO checkin_accounts VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload');
    this.accounts = new Map(db.prepare('SELECT id,payload FROM checkin_accounts ORDER BY rowid DESC').all().map(row => [row.id, JSON.parse(row.payload)]));
    for (const account of this.accounts.values()) {
      if (['running', 'queued'].includes(account.lastRun?.status)) {
        account.lastRun = { ...account.lastRun, status: 'error', message: '服务重启中断了上次执行', finishedAt: now() };
        this.save(account);
      }
    }
  }

  view(account) {
    const { password, ...publicFields } = account;
    return { ...publicFields, hasPassword: Boolean(password) };
  }
  list() { return [...this.accounts.values()].map(account => this.view(account)); }
  get(id) {
    const account = this.accounts.get(id);
    if (!account) throw problem(404, '账号不存在，请刷新列表');
    return account;
  }
  save(account) { this.write.run(account.id, JSON.stringify(account)); }
  busy(id) { return this.active.has(id) || this.pending.has(id); }

  add(input) {
    const settings = config(input);
    this.assertUnique(settings);
    const account = { ...settings, id: `account_${randomUUID()}`, createdAt: this.now(),
      ...(settings.autoCheckin ? { nextRunAt: this.now() } : {}) };
    this.save(account); this.accounts.set(account.id, account);
    if (account.autoCheckin) this.run(account.id, 'checkin', 'auto');
    return this.view(account);
  }

  assertUnique(settings, id) {
    if ([...this.accounts.values()].some(account => account.id !== id && account.baseUrl === settings.baseUrl && account.username === settings.username)) {
      throw problem(409, '此站点下的账号已存在');
    }
  }

  update(id, input) {
    const account = this.get(id);
    if (this.busy(id)) throw problem(409, '账号正在执行，请完成后再编辑');
    const settings = config(input, account);
    this.assertUnique(settings, id);
    const changedIdentity = account.username !== settings.username || account.baseUrl !== settings.baseUrl;
    const enabled = settings.autoCheckin && (!account.autoCheckin || changedIdentity);
    if (changedIdentity) {
      delete account.balance; delete account.lastRun; delete account.lastCheckin; delete account.checkedDay;
    }
    Object.assign(account, settings);
    account.nextRunAt = settings.autoCheckin ? (enabled ? this.now() : nextCheckinAt(this.now(), settings.checkinTime, account.checkedDay)) : undefined;
    this.save(account);
    if (enabled) this.run(id, 'checkin', 'auto');
    return this.view(account);
  }

  remove(id) {
    this.get(id);
    if (this.busy(id)) throw problem(409, '账号正在执行，请完成后再删除');
    this.db.prepare('DELETE FROM checkin_accounts WHERE id=?').run(id);
    this.accounts.delete(id);
    return true;
  }

  run(id, action, trigger = 'manual') {
    if (this.closing) throw problem(503, '服务正在关闭');
    if (!['checkin', 'balance'].includes(action)) throw problem(400, '调度操作无效');
    const account = this.get(id);
    if (this.busy(id)) throw problem(409, '账号正在执行，请勿重复调度');
    account.lastRun = { action, trigger, status: 'queued', message: '等待执行', startedAt: this.now() };
    this.save(account);
    this.pending.set(id, { action, trigger });
    this.pump();
    return this.view(account);
  }

  pump() {
    // Two isolated browsers at most; additional accounts are visibly queued.
    for (const [id, job] of this.pending) {
      if (this.closing || this.active.size >= 2) break;
      this.pending.delete(id);
      const account = this.get(id), controller = new AbortController();
      account.lastRun.status = 'running'; account.lastRun.message = '正在登录并查询站点';
      this.save(account);
      const active = { controller };
      this.active.set(id, active);
      const timeout = setTimeout(() => controller.abort(), 180_000);
      active.promise = this.execute(account, job, controller.signal).finally(() => {
        clearTimeout(timeout); this.active.delete(id); this.pump();
      });
      // Persistence errors must not become unhandled promise rejections or expose credentials.
      active.promise.catch(() => console.error('Failed to save account run; check the local database.'));
    }
  }

  async execute(account, job, signal) {
    let result;
    try { result = await this.runner({ ...account }, job.action, { signal, now: this.now }); }
    catch { result = { status: 'error', message: '账号调度失败，请检查浏览器和网络配置' }; }
    if (this.closing) return; // Persisted in-flight state allows automatic catch-up after restart.
    if (result.balance) account.balance = result.balance;
    if (job.action === 'checkin') {
      account.lastCheckin = result.checkin || { status: result.status, message: result.message, at: this.now() };
      if (result.checkin && ['success', 'already'].includes(result.checkin.status)) account.checkedDay = beijingDay(result.checkin.at);
      account.nextRunAt = account.autoCheckin ? nextCheckinAt(this.now(), account.checkinTime, account.checkedDay) : undefined;
    }
    account.lastRun = { ...account.lastRun, status: result.status, message: result.message, finishedAt: this.now() };
    this.save(account);
  }

  tick() {
    if (this.closing) return;
    for (const account of this.accounts.values()) {
      if (account.autoCheckin && (account.nextRunAt ?? 0) <= this.now() && !this.busy(account.id)) this.run(account.id, 'checkin', 'auto');
    }
  }

  async close() {
    this.closing = true;
    for (const job of this.active.values()) job.controller.abort();
    await Promise.allSettled([...this.active.values()].map(job => job.promise));
    this.pending.clear();
  }
}
