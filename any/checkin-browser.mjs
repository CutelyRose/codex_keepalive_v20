import { chromium } from 'playwright-core';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

const VERIFY = '站点要求人机验证或二次验证，请前往 AnyRouter 完成验证后重试';
const QUOTA_PER_DOLLAR = 500_000;
export const beijingDay = at => new Date(at + 8 * 3600_000).toISOString().slice(0, 10);

function failure(message, status = 'error') { return Object.assign(new Error(message), { outcome: status }); }

export async function chromePath() {
  if (process.env.ANYROUTER_CHROME_PATH) return process.env.ANYROUTER_CHROME_PATH;
  const paths = process.platform === 'win32' ? [
    join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
    join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ] : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] :
    ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const path of paths) { try { await access(path); return path; } catch { /* Try the next installed browser. */ } }
  throw failure('未找到 Chrome / Chromium，请安装浏览器或设置 ANYROUTER_CHROME_PATH');
}

function proxyFor(baseUrl) {
  const target = new URL(baseUrl);
  const bypass = process.env.NO_PROXY || process.env.no_proxy || '';
  if (bypass.split(',').some(item => {
    const host = item.trim().toLowerCase();
    return host && (host === '*' || host === target.host || host === target.hostname ||
      (host.startsWith('.') && (target.hostname === host.slice(1) || target.hostname.endsWith(host))));
  })) return undefined;
  const address = (target.protocol === 'https:' ? process.env.HTTPS_PROXY || process.env.https_proxy : '') ||
    process.env.HTTP_PROXY || process.env.http_proxy;
  if (!address) return undefined;
  const url = new URL(address);
  return { server: url.origin, ...(url.username ? { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) } : {}) };
}

function decode(response) {
  if (response.challenge?.toLowerCase() === 'challenge') throw failure(VERIFY, 'verification');
  if (response.denial?.toLowerCase().startsWith('denied')) throw failure('站点安全策略拦截请求，请前往 AnyRouter 查看');
  let payload;
  try { payload = JSON.parse(response.body); } catch { throw failure(`站点返回非 JSON 内容（HTTP ${response.status}），请检查登录页面或网络`); }
  if (!payload || typeof payload !== 'object') throw failure('站点响应格式无效');
  const message = String(payload.message || payload.msg || '');
  if (payload.data?.require_2fa || payload.data?.require_verification ||
      (payload.success !== true && /turnstile|verify you are human|人机验证|challenge|二次验证/i.test(message))) {
    throw failure(VERIFY, 'verification');
  }
  if (response.status === 401) throw failure('账号登录已失效，请检查用户名和密码后重新调度');
  if (response.status < 200 || response.status >= 300) throw failure(`站点拒绝请求（HTTP ${response.status}），请检查账号权限或网络`);
  return payload;
}

async function login(page, account) {
  const origin = new URL(account.baseUrl).origin;
  const loginPath = new URL('/api/user/login', origin).href;
  const response = page.waitForResponse(r => r.url().split('?')[0] === loginPath && r.request().method() === 'POST', { timeout: 60_000 })
    .then(async r => decode({ status: r.status(), body: await r.text(), challenge: r.headers()['cf-mitigated'], denial: r.headers()['x-tengine-error'] }))
    .catch(error => error);
  await page.goto(`${origin}/sign-in`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  const submitted = await page.waitForFunction(({ origin, username, password }) => {
    if (location.origin !== origin) return 'origin';
    const shown = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const find = (selector, root = document) => [...root.querySelectorAll(selector)].find(shown);
    if (find('iframe[src*="turnstile"], iframe[src*="captcha"], .nc-container, #nocaptcha') ||
        /verify you are human|人机验证|请进行验证/i.test(document.body?.innerText || '')) return 'verification';
    const user = find('#username, input[name="username"], input[name="email"], input[type="email"]');
    const pass = find('input[type="password"]');
    if (!user || !pass) {
      const entry = [...document.querySelectorAll('button, [role="tab"]')].find(el => shown(el) && !el.closest('form') &&
        (/邮箱或用户名|使用.*邮箱|邮箱登录|sign in with email|email or username/i.test(el.textContent) || el.querySelector('.semi-icon-mail, [aria-label="mail"]')));
      if (entry && !entry.dataset.checkinOpened) { entry.dataset.checkinOpened = 'true'; entry.click(); }
      return false;
    }
    const form = user.form;
    if (!form || pass.form !== form) return false;
    const submit = find('button[type="submit"], input[type="submit"], button:not([type])', form);
    if (!submit) return false;
    if (new URL(submit.getAttribute('formaction') || form.getAttribute('action') || location.href, document.baseURI).origin !== origin) return 'origin';
    let changed = false;
    for (const [input, value] of [[user, username], [pass, password]]) {
      if (input.value === value) continue;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      changed = true;
    }
    if (changed || submit.disabled) return false;
    submit.click();
    return 'submitted';
  }, { origin, username: account.username, password: account.password }, { polling: 200, timeout: 60_000 });
  const state = await submitted.jsonValue();
  await submitted.dispose();
  if (state === 'verification') throw failure(VERIFY, 'verification');
  if (state !== 'submitted') throw failure('登录页面或表单跳转到了其他站点，已停止提交凭据');
  const payload = await response;
  if (payload instanceof Error) throw payload;
  if (payload.success !== true) throw failure('登录失败，请检查用户名／邮箱和密码');
  const data = payload.data || {};
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  if (data.access_token) headers.Authorization = `Bearer ${data.access_token}`;
  const userId = data.id ?? data.user?.id;
  if (/^[1-9]\d*$/.test(String(userId))) headers['New-Api-User'] = String(userId);
  return { headers, sessionId: data.session?.sid };
}

async function browserRequest(page, baseUrl, method, path, headers) {
  const response = await page.evaluate(async ({ baseUrl, method, path, headers }) => {
    const url = new URL(path, baseUrl);
    if (url.origin !== location.origin) throw new Error('Unexpected origin');
    const res = await fetch(url.href, { method, headers, credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    return { status: res.status, body: await res.text(), challenge: res.headers.get('cf-mitigated'), denial: res.headers.get('x-tengine-error') };
  }, { baseUrl, method, path, headers });
  return decode(response);
}

function readBalance(payload, at) {
  const { quota, used_quota: usedQuota } = payload.data || {};
  if (payload.success !== true || typeof quota !== 'number' || !Number.isFinite(quota)) throw failure('余额接口未返回有效额度');
  return { quota, balance: quota / QUOTA_PER_DOLLAR, at,
    ...(typeof usedQuota === 'number' && Number.isFinite(usedQuota) ? { usedQuota, used: usedQuota / QUOTA_PER_DOLLAR } : {}) };
}

/** One isolated, ephemeral browser per run. Credentials never leave the configured origin. */
export async function runBrowserAccount(account, action, { signal, now = Date.now } = {}) {
  let browser, context, page, auth, checkin, balance;
  const abort = () => { void context?.close().catch(() => {}); };
  try {
    signal?.throwIfAborted();
    const executablePath = await chromePath();
    try {
      browser = await chromium.launch({ executablePath, headless: true, proxy: proxyFor(account.baseUrl), timeout: 30_000 });
    } catch { throw failure('无法启动 Chromium，请检查 ANYROUTER_CHROME_PATH、浏览器依赖或代理配置'); }
    signal?.throwIfAborted();
    context = await browser.newContext();
    signal?.addEventListener('abort', abort, { once: true });
    signal?.throwIfAborted();
    const origin = new URL(account.baseUrl).origin;
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      // Keep third-party scripts/images usable, but never send form/API credentials off-site.
      if (url.origin !== origin && (request.isNavigationRequest() || !['GET', 'HEAD'].includes(request.method()) ||
          request.headers().authorization || request.headers()['new-api-user'])) return route.abort();
      return route.continue();
    });
    page = await context.newPage();
    auth = await login(page, account);
    const request = (method, path) => browserRequest(page, account.baseUrl, method, path, auth.headers);
    if (action === 'checkin') {
      const status = await request('GET', `/api/user/checkin?month=${beijingDay(now()).slice(0, 7)}`);
      if (status.success !== true) throw failure('站点未返回有效签到状态，请前往 AnyRouter 检查');
      if (status.data?.stats?.checked_in_today === true) {
        checkin = { status: 'already', message: '今日已签到', at: now() };
      } else {
        const result = await request('POST', '/api/user/checkin');
        const message = String(result.message || result.msg || '');
        const success = result.success === true || (result.success === undefined && (result.ret === 1 || result.code === 0));
        const already = /已签到|已经签到|重复签到|already checked|already signed/i.test(message);
        if (!success && !already) throw failure('站点未确认签到成功，请前往 AnyRouter 检查');
        checkin = { status: already ? 'already' : 'success', message: already ? '今日已签到' : '签到成功', at: now(),
          ...(success && Number.isFinite(result.data?.quota_awarded) && result.data.quota_awarded >= 0 ? { reward: result.data.quota_awarded / QUOTA_PER_DOLLAR } : {}) };
      }
    }
    balance = readBalance(await request('GET', '/api/user/self'), now());
    return { status: 'success', message: checkin ? `${checkin.message}，余额已刷新` : '余额已刷新', checkin, balance };
  } catch (error) {
    // Upstream bodies and browser errors can contain secrets: use only our own fixed messages.
    const message = signal?.aborted ? '执行已中断，将在下次调度时重试' : error.outcome ? error.message : '浏览器请求失败或超时，请检查站点登录页面、网络及代理';
    return { status: checkin ? 'partial' : error.outcome || 'error', message: checkin ? `${checkin.message}；余额刷新失败：${message}` : message, checkin, balance };
  } finally {
    if (auth?.headers.Authorization && page && !signal?.aborted) {
      await browserRequest(page, account.baseUrl, 'POST', '/api/user/auth/logout', {
        ...auth.headers, ...(auth.sessionId ? { 'X-Auth-Session': auth.sessionId } : {}),
      }).catch(() => {});
    }
    signal?.removeEventListener('abort', abort);
    await browser?.close().catch(() => {});
  }
}
