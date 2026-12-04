import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { runBrowserAccount, chromePath } from '../checkin-browser.mjs';
import { startServer } from '../server.mjs';
import { checkinFixture } from './checkin-fixture.mjs';

process.env.NO_PROXY = [process.env.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
const dir = await mkdtemp(join(tmpdir(), 'anyrouter-checkin-browser-'));
const upstream = await checkinFixture();
const errors = [];
let browser, app;
try {
  const account = { name: 'Browser fixture', username: 'fixture@example.test', password: ' fixture-password ', baseUrl: upstream.url };
  const run = action => runBrowserAccount(account, action, { signal: AbortSignal.timeout(30_000) });
  let result = await run('checkin');
  assert.equal(result.status, 'success', result.message);
  assert.equal(result.checkin.reward, 5);
  assert.equal(result.balance.balance, 7);
  assert.equal(result.balance.used, 1);
  assert.equal(upstream.state.posts, 1);
  assert.equal(upstream.state.logouts, 1);
  assert.equal(upstream.state.secrets[0].password, account.password);
  result = await run('checkin');
  assert.equal(result.checkin.status, 'already');
  assert.equal(upstream.state.posts, 1, 'Already checked account was signed in again');
  upstream.state.quota = 0;
  result = await run('balance');
  assert.equal(result.balance.balance, 0, 'Zero balance was treated as missing');
  assert.equal(result.checkin, undefined);
  assert.equal(upstream.state.posts, 1, 'Balance refresh posted a check-in');
  for (const [mode, status] of [['verification', 'verification'], ['second-factor', 'verification'], ['bad-password', 'error'], ['explicit-false', 'error'], ['unknown-success', 'error'], ['numeric-success', 'success'], ['missing-quota', 'partial']]) {
    upstream.state.mode = mode; upstream.state.checked = false;
    result = await run('checkin');
    assert.equal(result.status, status, `${mode}: ${result.message}`);
    assert.equal(JSON.stringify(result).includes(account.password), false);
    if (mode === 'missing-quota') { assert.equal(result.balance, undefined); assert.equal(result.checkin.status, 'success'); }
  }
  console.log('Real browser upstream checks passed: form login, cookies/token/user headers, check-in, already, zero balance, verification, partial failure, password redaction.');

  upstream.state.mode = 'success'; upstream.state.checked = false;
  app = await startServer({ port: 0, dbPath: join(dir, 'app.sqlite') });
  browser = await chromium.launch({ executablePath: await chromePath(), headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.url + '/#accounts');
  await page.getByRole('heading', { name: '账号签到', exact: true }).waitFor();
  await page.locator('.account-toolbar').getByRole('button', { name: '添加账号', exact: true }).click();
  const form = page.locator('#account-form');
  await form.getByLabel('账号名称', { exact: true }).fill('签到测试账号');
  await form.getByLabel('站点地址', { exact: true }).fill(upstream.url);
  await form.getByLabel('用户名／邮箱', { exact: true }).fill(account.username);
  await form.getByLabel('密码', { exact: true }).fill(account.password);
  await form.getByRole('button', { name: '保存账号' }).click();
  await page.locator('.account-card .account-result').filter({ hasText: '签到成功，余额已刷新' }).waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('.account-card').count(), 1);
  assert.equal((await page.locator('.account-card').innerText()).includes(account.password), false);
  const before = upstream.state.posts;
  upstream.state.quota = 1234567;
  await page.getByRole('button', { name: '仅刷新余额', exact: true }).click();
  await page.locator('.account-balance dd').filter({ hasText: '$2.469134' }).waitFor({ timeout: 30_000 });
  assert.equal(upstream.state.posts, before);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await form.getByLabel('密码', { exact: true }).inputValue(), '');
  await form.getByLabel('启用每日自动签到').uncheck();
  await form.getByRole('button', { name: '保存账号' }).click();
  await page.locator('.account-details dd').filter({ hasText: '已关闭' }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: '仅刷新余额', exact: true }).waitFor();
  assert.match(await page.locator('.account-balance').innerText(), /2\.469134/);
  await mkdir(resolve('../artifacts'), { recursive: true });
  await page.screenshot({ path: resolve('../artifacts/accounts-desktop.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Mobile view overflows');
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: resolve('../artifacts/accounts-mobile.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await page.evaluate(() => document.querySelector('dialog[open]').getBoundingClientRect().width <= innerWidth), true);
  await page.screenshot({ path: resolve('../artifacts/accounts-form-mobile.png'), animations: 'disabled' });
  await form.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '切换到深色模式', exact: true }).click();
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: resolve('../artifacts/accounts-dark-mobile.png'), fullPage: true, animations: 'disabled' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [width, height] of [[375, 812], [812, 375], [768, 1024]]) {
    await page.setViewportSize({ width, height });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Layout overflows at ${width}px`);
  }
  assert.deepEqual(errors, []);
  console.log('Console browser checks passed: add and auto-run, manual real balance, disable schedule, password edit, reload, mobile layout and dark theme.');
} finally {
  await browser?.close(); await app?.close(); await upstream.close();
  assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('anyrouter-checkin-browser-'));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
