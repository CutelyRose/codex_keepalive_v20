// Runs only against the disposable Compose project created by GitHub Actions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const origin = process.env.ANYROUTER_ORIGIN;
assert.equal(process.env.COMPOSE_PROJECT_NAME, 'anyrouter-ci');
assert.equal(origin, 'http://127.0.0.1:8787');
let cookie = '';
async function login() {
  const response = await fetch(origin + '/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.ANYROUTER_PASSWORD }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  cookie = response.headers.get('set-cookie').split(';')[0];
}
async function request(path, body) {
  const response = await fetch(origin + path, {
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
}
assert.equal((await fetch(origin)).status, 200);
assert.equal((await fetch(origin + '/api/keys')).status, 401);
await login();
assert.equal((await request('/api/health')).ok, true);
assert.equal(execFileSync('docker', ['compose', 'exec', '-T', 'anyrouter', 'id', '-u'], { encoding: 'utf8' }).trim(), '1000');
function checkChromium() {
  // Exercise both browser slots under the real read-only Compose filesystem.
  execFileSync('docker', ['compose', 'exec', '-T', 'anyrouter', 'node', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { chromium } from 'playwright-core';
    const results = await Promise.allSettled(Array.from({length: 2}, async () => {
      const browser = await chromium.launch({headless: true, executablePath: process.env.ANYROUTER_CHROME_PATH});
      try {
        const page = await browser.newPage();
        await page.setContent('<p>Chromium ready</p>');
        assert.equal(await page.textContent('p'), 'Chromium ready');
      } finally { await browser.close(); }
    }));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  `], { stdio: 'inherit' });
}
checkChromium();
const account = await request('/api/accounts', { name: 'Container account', username: 'fixture@example.test', password: 'container-test-only', autoCheckin: false });
assert.equal('password' in account, false);
const key = await request('/api/keys', { alias: 'Container key', value: 'sk-container-test-only', baseUrl: 'http://127.0.0.1:1' });
const task = await request('/api/tasks', {
  config: { name: 'Container persistence check', channel: 'gpt', keyId: key.id, baseUrl: 'http://127.0.0.1:1',
    model: 'gpt-ci', prompt: 'Reply OK', maxAttempts: 1, concurrency: 1, intervalSeconds: .5, timeoutSeconds: 30,
    keepalive: false, keepaliveMinSeconds: 60, keepaliveMaxSeconds: 90,
    telegramChatId: '', telegramBotToken: '', oneMillion: false },
});
await request(`/api/tasks/${task.id}/pause`, {});
const saved = (await request('/api/tasks')).find(row => row.id === task.id);
assert.ok(['paused', 'exhausted'].includes(saved.status));
assert.equal(JSON.stringify(saved).includes('sk-container-test-only'), false);
execFileSync('docker', ['compose', 'restart'], { stdio: 'inherit' });
let ready = false;
for (let attempt = 0; attempt < 60; attempt++) {
  try { ready = (await request('/api/health')).ok; } catch { /* Container is starting. */ }
  if (ready) break;
  await delay(1000);
}
assert.equal(ready, true, 'Container did not recover after restart');
checkChromium();
assert.equal((await request('/api/auth/session')).authenticated, false);
await login();
assert.deepEqual((await request('/api/keys')).find(row => row.id === key.id), key);
assert.deepEqual((await request('/api/accounts')).find(row => row.id === account.id), account);
const restored = (await request('/api/tasks')).find(row => row.id === task.id);
assert.equal(restored.sessionId, saved.sessionId);
assert.equal(restored.status, saved.status);
await request('/api/auth/logout', {});
assert.equal((await request('/api/auth/session')).authenticated, false);
console.log('Container checks passed: login/logout, server keys, account persistence, Chromium launch, non-root user, SQLite persistence, restart.');
