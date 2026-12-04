import { createServer } from 'node:http';

/** Disposable upstream exercises the real login form and same-browser API requests. */
export async function checkinFixture() {
  const state = { mode: 'success', quota: 1000000, used: 500000, checked: false, posts: 0, logins: 0, reads: 0, logouts: 0, secrets: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/sign-in') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(state.mode === 'verification' ? '<p>请进行验证，人机验证</p>' : `<!doctype html><html><body><form><label>用户名<input name="username"></label><label>密码<input type="password" name="password"></label><button type="submit">登录</button></form><script>
        document.querySelector('form').addEventListener('submit',async event=>{event.preventDefault();await fetch('/api/user/login?turnstile=',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:event.target.username.value,password:event.target.password.value})});});
      </script></body></html>`);
      return;
    }
    if (url.pathname === '/api/user/login') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      state.secrets.push(body); state.logins++;
      if (state.mode === 'bad-password') { json(200, { success: false, message: body.password }); return; }
      res.setHeader('Set-Cookie', 'session=fixture-only; HttpOnly; SameSite=Lax; Path=/');
      json(200, { success: true, data: { id: 42, access_token: 'fixture-token', session: { sid: 'fixture-sid' }, require_2fa: state.mode === 'second-factor' } }); return;
    }
    if (req.headers.cookie !== 'session=fixture-only' || req.headers.authorization !== 'Bearer fixture-token' || req.headers['new-api-user'] !== '42') {
      json(401, { success: false }); return;
    }
    if (url.pathname === '/api/user/checkin') {
      if (req.method === 'GET') { json(200, { success: true, data: { stats: { checked_in_today: state.checked } } }); return; }
      state.posts++;
      if (state.mode === 'explicit-false') { json(200, { success: false, code: 0, ret: 1 }); return; }
      if (state.mode === 'unknown-success') { json(200, { message: 'ok' }); return; }
      state.checked = true; state.quota += 2500000;
      json(200, state.mode === 'numeric-success' ? { ret: 1 } : { success: true, data: { quota_awarded: 2500000 } }); return;
    }
    if (url.pathname === '/api/user/self') {
      state.reads++;
      if (state.mode === 'missing-quota') { json(200, { success: true, data: {} }); return; }
      json(200, { success: true, data: { quota: state.quota, used_quota: state.used } }); return;
    }
    if (url.pathname === '/api/user/auth/logout') { state.logouts++; json(200, { success: true }); return; }
    json(404, { success: false });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { state, url: `http://127.0.0.1:${server.address().port}`, async close() { server.closeAllConnections(); await new Promise(done => server.close(done)); } };
}
