import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CheckinService, nextCheckinAt } from '../checkin-service.mjs';
import { startServer } from '../server.mjs';

const input = { name: 'Test account', username: 'test@example.com', password: ' test password ', baseUrl: 'https://anyrouter.top', checkinTime: '08:00' };
const result = at => ({ status: 'success', message: '签到成功，余额已刷新', checkin: { status: 'success', message: '签到成功', at }, balance: { quota: 1250000, balance: 2.5, at } });
async function until(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await delay(10); }
  assert.fail('Timed out waiting for account result');
}

test('Beijing daily schedule handles exact time, midnight and month/year boundaries', () => {
  assert.equal(new Date(nextCheckinAt(Date.parse('2026-12-31T23:59:59+08:00'), '00:00')).toISOString(), '2026-12-31T16:00:00.000Z');
  assert.equal(new Date(nextCheckinAt(Date.parse('2026-12-04T07:00:00+08:00'), '08:00', '2026-12-04')).toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(new Date(nextCheckinAt(Date.parse('2026-12-04T08:00:00+08:00'), '08:00')).toISOString(), '2026-12-05T00:00:00.000Z');
});

test('new accounts run once, manual balance does not sign in, failed refresh keeps timestamp, passwords stay private', async t => {
  const db = new DatabaseSync(':memory:');
  let at = Date.parse('2026-12-04T09:00:00+08:00'), fail = false;
  const calls = [];
  const service = new CheckinService(db, { now: () => at, runner: async (account, action) => {
    calls.push(action);
    assert.equal(account.password, input.password);
    return fail ? { status: 'error', message: '查询失败' } : action === 'checkin' ? result(at) : { status: 'success', message: '余额已刷新', balance: { balance: 1, at } };
  } });
  t.after(async () => { await service.close(); db.close(); });
  const saved = service.add(input);
  await until(() => !service.busy(saved.id));
  assert.equal(service.list()[0].hasPassword, true);
  assert.equal(JSON.stringify(service.list()).includes(input.password), false);
  assert.equal('password' in saved, false);
  const first = service.list()[0];
  assert.equal(first.balance.balance, 2.5);
  assert.equal(first.checkedDay, '2026-12-04');
  service.tick(); service.tick();
  assert.deepEqual(calls, ['checkin']);
  at += 60_000;
  service.run(saved.id, 'balance');
  await until(() => !service.busy(saved.id));
  assert.equal(service.list()[0].balance.balance, 1);
  assert.deepEqual(service.list()[0].lastCheckin, first.lastCheckin);
  assert.equal(service.list()[0].nextRunAt, first.nextRunAt);
  const balance = service.list()[0].balance;
  fail = true; at += 60_000;
  service.run(saved.id, 'balance');
  await until(() => !service.busy(saved.id));
  assert.deepEqual(service.list()[0].balance, balance);
  assert.equal(service.list()[0].lastRun.status, 'error');
  service.update(saved.id, { password: '', name: 'Renamed', autoCheckin: false });
  assert.equal(service.get(saved.id).password, input.password);
  at += 86400_000; service.tick();
  assert.deepEqual(calls, ['checkin', 'balance', 'balance']);
  service.update(saved.id, { autoCheckin: true });
  await until(() => !service.busy(saved.id));
  assert.equal(calls.length, 4);
  service.update(saved.id, { username: 'different@example.com', autoCheckin: false });
  assert.equal(service.list()[0].balance, undefined);
  assert.equal(service.list()[0].lastCheckin, undefined);
});

test('two browsers maximum, duplicate manual jobs blocked, edit/delete cannot race a running account', async t => {
  const db = new DatabaseSync(':memory:');
  const release = [];
  const service = new CheckinService(db, { runner: () => new Promise(resolveJob => release.push(() => resolveJob(result(Date.now())))) });
  t.after(async () => { for (const finish of release) finish(); await service.close(); db.close(); });
  const accounts = Array.from({ length: 4 }, (_, i) => service.add({ ...input, username: `user${i}` }));
  assert.equal(release.length, 2);
  assert.equal(service.list().filter(a => a.lastRun.status === 'queued').length, 2);
  for (const account of accounts) {
    assert.throws(() => service.run(account.id, 'balance'), { status: 409 });
    assert.throws(() => service.update(account.id, { name: 'Changed' }), { status: 409 });
    assert.throws(() => service.remove(account.id), { status: 409 });
  }
  release[0]();
  await until(() => release.length === 3);
  release[1](); release[2]();
  await until(() => release.length === 4);
  release[3]();
  await until(() => service.active.size === 0);
  assert.equal(service.list().every(a => a.lastRun.status === 'success'), true);
});

test('account validation and duplicate identity validation do not mutate existing records', async t => {
  const db = new DatabaseSync(':memory:');
  const service = new CheckinService(db);
  t.after(async () => { await service.close(); db.close(); });
  const saved = service.add({ ...input, autoCheckin: false });
  for (const invalid of [{ password: '' }, { autoCheckin: 'true' }, { checkinTime: '24:00' }, { checkinTime: '8:0' }, { baseUrl: 'https://user:password@example.com' }, { baseUrl: 'file:///data' }, { baseUrl: 'https://anyrouter.top/v1' }]) {
    assert.throws(() => service.add({ ...input, ...invalid }), { status: 400 });
  }
  assert.throws(() => service.add({ ...input, autoCheckin: false }), { status: 409 });
  assert.throws(() => service.update(saved.id, { checkinTime: '99:00' }), { status: 400 });
  assert.deepEqual(service.list(), [saved]);
  service.remove(saved.id);
  assert.equal(service.list().length, 0);
});

test('automatic interrupted/overdue jobs resume after SQLite restart; disabled accounts stay disabled', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'anyrouter-accounts-'));
  const path = join(dir, 'accounts.sqlite');
  t.after(async () => {
    await service.close(); db.close();
    assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('anyrouter-accounts-'));
    await rm(dir, { recursive: true, force: true });
  });
  let at = Date.parse('2026-12-04T09:00:00+08:00');
  let db = new DatabaseSync(path);
  let service = new CheckinService(db, { now: () => at, runner: (_account, _action, { signal }) => new Promise(done => signal.addEventListener('abort', () => done({ status: 'error', message: '中断' }), { once: true })) });
  const active = service.add(input);
  service.add({ ...input, username: 'disabled', autoCheckin: false });
  await service.close(); db.close();
  at += 86400_000;
  const called = [];
  db = new DatabaseSync(path);
  service = new CheckinService(db, { now: () => at, runner: async account => { called.push(account.id); return result(at); } });
  service.tick();
  await until(() => !service.busy(active.id));
  assert.deepEqual(called, [active.id]);
  service.tick();
  assert.equal(called.length, 1);
  assert.equal(service.get(active.id).checkedDay, '2026-12-05');
});

test('account API requires login and same origin, returns 202 immediately and persists private credentials', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'anyrouter-accounts-api-'));
  const app = await startServer({ port: 0, password: 'account-test-password', dbPath: join(dir, 'app.sqlite'),
    accountRunner: async () => { await delay(80); return result(Date.now()); } });
  t.after(async () => {
    await app.close();
    assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('anyrouter-accounts-api-'));
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal((await fetch(app.url + '/api/accounts')).status, 401);
  const login = await fetch(app.url + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'account-test-password' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const request = (path, method = 'GET', body, extraHeaders = {}) => fetch(app.url + path, {
    method, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...extraHeaders }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await request('/api/accounts', 'POST', input, { Origin: 'https://evil.example' })).status, 403);
  const added = await request('/api/accounts', 'POST', { ...input, autoCheckin: false });
  assert.equal(added.status, 201);
  const saved = await added.json();
  assert.equal('password' in saved, false);
  assert.equal((await request(`/api/accounts/${saved.id}/balance`, 'POST', {})).status, 202);
  assert.equal((await request(`/api/accounts/${saved.id}/checkin`, 'POST', {})).status, 409);
  await until(() => !app.accounts.busy(saved.id));
  const records = await (await request('/api/accounts')).json();
  assert.equal(records[0].lastRun.status, 'success');
  assert.equal(JSON.stringify(records).includes(input.password), false);
  assert.equal((await request(`/api/accounts/${saved.id}`, 'PATCH', { password: '', name: 'Edited' })).status, 200);
  assert.equal((await request(`/api/accounts/${saved.id}`, 'DELETE')).status, 200);
});
