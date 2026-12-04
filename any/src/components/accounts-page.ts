import { serverRequest } from '../core/api-client';
import { escapeHtml as esc, formatDateTime } from '../core/utils';

type RunStatus = 'queued' | 'running' | 'success' | 'error' | 'verification' | 'partial';
interface Account {
  id: string;
  name: string;
  username: string;
  baseUrl: string;
  autoCheckin: boolean;
  checkinTime: string;
  hasPassword: boolean;
  nextRunAt?: number;
  balance?: { balance: number; used?: number; at: number };
  lastCheckin?: { status: string; message: string; at: number; reward?: number };
  lastRun?: { action: 'checkin' | 'balance'; trigger: 'auto' | 'manual'; status: RunStatus; message: string; startedAt: number; finishedAt?: number };
}

const busy = (account: Account): boolean => ['queued', 'running'].includes(account.lastRun?.status || '');
const money = (value: number): string => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value);
const time = (value?: number): string => value ? formatDateTime(value) : '尚未执行';
const STATUS: Record<RunStatus, [string, string]> = {
  queued: ['排队中', 'blue'], running: ['执行中', 'blue'], success: ['已完成', 'green'],
  error: ['执行失败', 'red'], verification: ['需要验证', 'amber'], partial: ['余额未更新', 'amber'],
};

export class AccountsPage extends HTMLElement {
  private accounts: Account[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;
  private editingId?: string;
  private saving = false;
  private activeButton?: HTMLElement;
  private listMarkup = '';
  private readError = false;

  connectedCallback(): void {
    this.innerHTML = `
      <div class="info-banner"><p>服务端每日自动签到，关闭页面后继续运行。新增账号默认立即签到；手动调度会重新登录并查询最新余额。签到时间按北京时间，余额以查询时间为准。</p></div>
      <div class="account-toolbar">
        <p class="muted-text" data-account-count role="status">正在读取账号…</p>
        <div class="account-actions"><button class="button secondary" type="button" data-account-action="refresh-all">全部刷新余额</button><button class="button primary" type="button" data-account-action="add">添加账号</button></div>
      </div>
      <p class="account-feedback" role="status" data-account-feedback></p>
      <div class="account-list" aria-label="AnyRouter 账号列表" aria-busy="true"></div>
      <dialog class="key-dialog account-dialog" aria-labelledby="account-dialog-title">
        <form class="dialog-card" id="account-form">
          <div class="dialog-head"><h2 id="account-dialog-title">添加账号</h2><button class="icon-button" type="button" data-account-action="close" aria-label="关闭账号表单">×</button></div>
          <label class="field"><span>账号名称</span><input name="name" required maxlength="40" autocomplete="off" placeholder="例如：日常账号"></label>
          <label class="field"><span id="account-url-label">站点地址</span><input name="baseUrl" type="url" value="https://anyrouter.top" required maxlength="500" aria-labelledby="account-url-label" aria-describedby="account-url-help"><small id="account-url-help">填写 AnyRouter 网站根地址。</small></label>
          <label class="field"><span>用户名／邮箱</span><input name="username" required maxlength="200" autocomplete="off"></label>
          <label class="field"><span id="account-password-label">密码</span><input name="password" type="password" required maxlength="1024" autocomplete="new-password" aria-labelledby="account-password-label" aria-describedby="account-password-help"><small id="account-password-help" data-password-help>使用 AnyRouter 登录密码，账号凭据仅保存在服务端。</small></label>
          <label class="field"><span>每日签到时间（北京时间）</span><input name="checkinTime" type="time" value="08:00" required></label>
          <label class="check-label"><input name="autoCheckin" type="checkbox" checked> 启用每日自动签到</label>
          <p class="account-form-error" role="alert"></p>
          <div class="dialog-actions"><button class="button secondary" type="button" data-account-action="close">取消</button><button class="button primary" type="submit">保存账号</button></div>
        </form>
      </dialog>`;
    this.addEventListener('click', this.onClick);
    this.querySelector('form')!.addEventListener('submit', this.onSubmit);
    this.querySelector('dialog')!.addEventListener('close', () => {
      this.querySelector<HTMLFormElement>('form')!.reset();
      this.activeButton?.focus();
    });
    void this.poll();
  }

  disconnectedCallback(): void {
    clearTimeout(this.timer);
    ++this.revision;
    this.removeEventListener('click', this.onClick);
    this.querySelector<HTMLFormElement>('form')?.reset();
  }

  private async poll(): Promise<void> {
    try { await this.refresh(); }
    catch (error) { if (this.isConnected) { this.readError = true; this.feedback(error instanceof Error ? error.message : '账号列表读取失败', true); } }
    finally { if (this.isConnected) this.timer = setTimeout(() => void this.poll(), 2000); }
  }

  private async refresh(): Promise<void> {
    const revision = ++this.revision;
    const accounts = await serverRequest<Account[]>('/api/accounts');
    if (revision !== this.revision || !this.isConnected) return;
    if (this.readError) { this.feedback(''); this.readError = false; }
    this.accounts = accounts;
    this.renderList();
  }

  private renderList(): void {
    const count = this.querySelector<HTMLElement>('[data-account-count]')!;
    count.textContent = `${this.accounts.length} 个账号 · ${this.accounts.filter(a => a.autoCheckin).length} 个自动签到 · ${this.accounts.filter(busy).length} 个执行中`;
    const list = this.querySelector<HTMLElement>('.account-list')!;
    list.setAttribute('aria-busy', 'false');
    const markup = this.accounts.length ? this.accounts.map(account => {
      const running = busy(account), run = account.lastRun;
      const [label, tone] = run ? STATUS[run.status] : ['待调度', 'neutral'];
      return `<article class="surface account-card" data-account-id="${account.id}" aria-label="${esc(account.name)}">
        <div class="account-card-head"><div><h2>${esc(account.name)}</h2><p>${esc(account.username)}</p><a href="${esc(account.baseUrl)}/sign-in" target="_blank" rel="noopener noreferrer">${esc(account.baseUrl)}</a></div><ar-status-pill tone="${tone}" label="${label}"></ar-status-pill></div>
        <dl class="account-balance"><div><dt>最近余额（USD）</dt><dd>${account.balance ? money(account.balance.balance) : '—'}</dd></div><div><dt>累计消耗（USD）</dt><dd>${account.balance?.used !== undefined ? money(account.balance.used) : '—'}</dd></div></dl>
        <p class="account-balance-time">余额查询时间：${account.balance ? esc(time(account.balance.at)) : '尚未查询'}</p>
        <dl class="account-details"><div><dt>自动签到</dt><dd>${account.autoCheckin ? `每日 ${account.checkinTime}（北京时间）` : '已关闭'}</dd></div>
          <div><dt>下次签到</dt><dd>${account.autoCheckin ? (running && account.nextRunAt && account.nextRunAt <= Date.now() ? '本次正在执行' : esc(time(account.nextRunAt))) : '手动调度'}</dd></div>
          <div><dt>最近签到</dt><dd>${account.lastCheckin ? `${esc(account.lastCheckin.message)}${account.lastCheckin.reward !== undefined ? ` · 奖励 ${money(account.lastCheckin.reward)}` : ''}<small>${esc(time(account.lastCheckin.at))}</small>` : '尚未签到'}</dd></div></dl>
        <p class="account-result ${run && ['error', 'verification', 'partial'].includes(run.status) ? 'account-result-error' : ''}" role="status">${run ? `${run.trigger === 'auto' ? '自动' : '手动'}${run.action === 'checkin' ? '签到' : '查询余额'} · ${esc(run.message)}<small>${esc(time(run.finishedAt || run.startedAt))}</small>` : '保存后可手动签到或查询余额。'}</p>
        <div class="account-actions"><button type="button" class="button primary" data-account-action="checkin" ${running ? 'disabled' : ''}>立即签到并刷新</button><button type="button" class="button secondary" data-account-action="balance" ${running ? 'disabled' : ''}>仅刷新余额</button><button type="button" class="button secondary" data-account-action="edit" ${running ? 'disabled' : ''}>编辑</button><button type="button" class="button secondary" data-account-action="delete" ${running ? 'disabled' : ''}>删除</button></div>
      </article>`;
    }).join('') : '<div class="surface account-empty"><h2>添加第一个 AnyRouter 账号</h2><p>填写用户名／邮箱和密码，即可自动签到并查询余额。</p><button class="button primary" type="button" data-account-action="add">添加账号</button></div>';
    if (this.listMarkup !== markup) {
      const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
      const id = focused?.closest<HTMLElement>('[data-account-id]')?.dataset.accountId;
      const action = focused?.dataset.accountAction;
      list.innerHTML = markup;
      this.listMarkup = markup;
      if (id && action) list.querySelector<HTMLElement>(`[data-account-id="${id}"] [data-account-action="${action}"]:not(:disabled)`)?.focus({ preventScroll: true });
    }
  }

  private feedback(message: string, error = false): void {
    const node = this.querySelector<HTMLElement>('[data-account-feedback]')!;
    node.textContent = message;
    node.classList.toggle('account-result-error', error);
  }

  private open(account?: Account): void {
    const dialog = this.querySelector<HTMLDialogElement>('dialog')!;
    const form = dialog.querySelector<HTMLFormElement>('form')!;
    form.reset(); this.editingId = account?.id;
    const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
    if (account) {
      for (const name of ['name', 'username', 'baseUrl', 'checkinTime'] as const) input(name).value = account[name];
      input('autoCheckin').checked = account.autoCheckin;
    }
    input('password').required = !account;
    this.querySelector('#account-dialog-title')!.textContent = account ? '编辑账号' : '添加账号';
    this.querySelector('[data-password-help]')!.textContent = account ? '密码留空保留原密码。' : '使用 AnyRouter 登录密码，账号凭据仅保存在服务端。';
    this.querySelector('.account-form-error')!.textContent = '';
    this.activeButton = document.activeElement as HTMLElement;
    dialog.showModal(); input('name').focus();
  }

  private readonly onClick = (event: Event): void => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-account-action]');
    if (!button || button.disabled) return;
    void this.clickAction(button).catch(error => this.feedback(error instanceof Error ? error.message : '操作失败', true));
  };

  private async clickAction(button: HTMLButtonElement): Promise<void> {
    const action = button.dataset.accountAction;
    const id = button.closest<HTMLElement>('[data-account-id]')?.dataset.accountId;
    const account = this.accounts.find(a => a.id === id);
    if (action === 'add') { this.open(); return; }
    if (action === 'edit' && account) { this.open(account); return; }
    if (action === 'close') { if (!this.saving) this.querySelector<HTMLDialogElement>('dialog')!.close(); return; }
    button.disabled = true;
    ++this.revision;
    try {
      if (action === 'refresh-all') {
        const available = this.accounts.filter(a => !busy(a));
        if (!available.length) { this.feedback('暂无可调度账号，正在执行的账号请稍候。'); return; }
        const results = await Promise.allSettled(available.map(a => serverRequest(`/api/accounts/${a.id}/balance`, 'POST', {})));
        const failed = results.filter(r => r.status === 'rejected').length;
        this.feedback(`已提交 ${results.length - failed} 个余额查询${failed ? `，${failed} 个提交失败，请刷新后重试` : '，结果将自动更新'}`, failed > 0);
      } else if (action === 'delete' && account) {
        if (!window.confirm(`删除账号“${account.name}”及其保存的登录凭据？`)) return;
        await serverRequest(`/api/accounts/${id}`, 'DELETE');
        this.feedback('账号已删除。');
      } else if ((action === 'checkin' || action === 'balance') && account) {
        await serverRequest(`/api/accounts/${id}/${action}`, 'POST', {});
        this.feedback(`${account.name} 已提交${action === 'checkin' ? '签到' : '余额查询'}，结果将自动更新。`);
      }
      await this.refresh();
    } finally { button.disabled = false; }
  }

  private readonly onSubmit = (event: SubmitEvent): void => {
    event.preventDefault();
    void this.save();
  };

  private async save(): Promise<void> {
    const form = this.querySelector<HTMLFormElement>('form')!;
    if (this.saving || !form.reportValidity()) return;
    this.saving = true;
    ++this.revision;
    const button = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    button.disabled = true; button.textContent = '保存中…';
    const values = new FormData(form);
    const input = Object.fromEntries(['name', 'username', 'baseUrl', 'password', 'checkinTime'].map(name => [name, values.get(name)]));
    try {
      await serverRequest(`/api/accounts${this.editingId ? `/${this.editingId}` : ''}`, this.editingId ? 'PATCH' : 'POST', { ...input, autoCheckin: values.has('autoCheckin') });
      this.querySelector<HTMLDialogElement>('dialog')!.close();
      this.feedback('账号已保存，调度状态将自动更新。');
      await this.refresh();
    } catch (error) {
      this.querySelector('.account-form-error')!.textContent = error instanceof Error ? error.message : '账号保存失败';
    } finally { this.saving = false; button.disabled = false; button.textContent = '保存账号'; }
  }
}

customElements.define('ar-accounts-page', AccountsPage);
