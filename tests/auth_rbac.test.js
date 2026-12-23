const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const API_BASE = process.env.API_BASE_URL || 'http://127.0.0.1:5180';

async function apiFetch(path, { method = 'GET', headers = {}, body } = {}) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const res = await fetch(`${API_BASE}${path}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, data: json };
}

function extractSessionCookie(headers) {
  const raw = headers.get('set-cookie') || '';
  const match = raw.match(/dt_admin_sid=([^;]+)/);
  assert.ok(match, `expected dt_admin_sid cookie in Set-Cookie, got: ${raw}`);
  return `dt_admin_sid=${match[1]}`;
}

async function loginAdmin(username, password) {
  const res = await apiFetch('/api/admin/auth/login', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(res.status, 200, `admin login failed for ${username}: ${JSON.stringify(res.data)}`);
  assert.equal(res.data.ok, true);
  return {
    cookie: extractSessionCookie(res.headers),
    user: res.data.user,
  };
}

async function logoutAdmin(cookie) {
  if (!cookie) return;
  await apiFetch('/api/admin/auth/logout', {
    method: 'POST',
    headers: { Cookie: cookie },
    body: {},
  }).catch(() => {});
}

async function loginMiniapp(phone, password) {
  const res = await apiFetch('/api/miniapp/auth/login', {
    method: 'POST',
    body: { phone, password },
  });
  assert.equal(res.status, 200, `miniapp login failed for ${phone}: ${JSON.stringify(res.data)}`);
  assert.ok(res.data.token, 'expected miniapp bearer token');
  return res.data.token;
}

describe('RBAC & Session Isolation', () => {
  const adminCookies = [];
  const miniappTokens = [];

  after(async () => {
    await Promise.all(adminCookies.map((c) => logoutAdmin(c)));
    await Promise.all(
      miniappTokens.map((t) =>
        apiFetch('/api/miniapp/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${t}` },
          body: {},
        }).catch(() => {})
      )
    );
  });

  it('rejects unauthenticated requests to protected endpoints with 401', async () => {
    const protectedGets = [
      '/api/a/analytics',
      '/api/settle/pending',
      '/api/orders/score',
      '/api/d/d1-overview',
      '/api/admin/users',
      '/api/stream',
      '/api/miniapp/me',
    ];
    for (const path of protectedGets) {
      const res = await apiFetch(path);
      assert.equal(res.status, 401, `expected 401 for unauthenticated GET ${path}, got ${res.status}`);
    }

    const protectedPosts = [
      '/api/orders/new',
      '/api/settle',
      '/api/zones/add',
      '/api/sim/speed',
      '/api/miniapp/order',
    ];
    for (const path of protectedPosts) {
      const res = await apiFetch(path, { method: 'POST', body: {} });
      assert.equal(res.status, 401, `expected 401 for unauthenticated POST ${path}, got ${res.status}`);
    }
  });

  it('enforces role_a..role_d permissions and returns 403 on unauthorized routes', async () => {
    const a = await loginAdmin('role_a', 'demo123');
    const b = await loginAdmin('role_d', 'demo123');
    const c = await loginAdmin('role_c', 'demo123');
    const d = await loginAdmin('role_b', 'demo123');
    adminCookies.push(a.cookie, b.cookie, c.cookie, d.cookie);

    // role_a: allowed on A routes, 403 on D/C/SUPER
    assert.equal((await apiFetch('/api/a/analytics', { headers: { Cookie: a.cookie } })).status, 200);
    assert.equal((await apiFetch('/api/settle/pending', { headers: { Cookie: a.cookie } })).status, 403);
    assert.equal((await apiFetch('/api/orders/new', { method: 'POST', headers: { Cookie: a.cookie }, body: {} })).status, 403);
    assert.equal((await apiFetch('/api/admin/users', { headers: { Cookie: a.cookie } })).status, 403);

    // role_d: allowed on /api/capacity, /api/b/maint-advice & /api/zones/* (v0.8.0 NFZ moved to B), 403 on A ledger & D settle
    assert.equal((await apiFetch('/api/capacity', { headers: { Cookie: b.cookie } })).status, 200);
    assert.equal((await apiFetch('/api/b/maint-advice', { headers: { Cookie: b.cookie } })).status, 200);
    assert.equal((await apiFetch('/api/zones/add', { method: 'POST', headers: { Cookie: b.cookie }, body: {} })).status, 400);
    assert.equal((await apiFetch('/api/a/ledger', { headers: { Cookie: b.cookie } })).status, 403);
    assert.equal((await apiFetch('/api/settle/pending', { headers: { Cookie: b.cookie } })).status, 403);

    // role_c: allowed on /api/cost & /api/orders/score, 403 on /api/settle & /api/a/analytics
    assert.equal((await apiFetch('/api/cost', { headers: { Cookie: c.cookie } })).status, 200);
    assert.equal((await apiFetch('/api/orders/score', { headers: { Cookie: c.cookie } })).status, 400);
    assert.equal((await apiFetch('/api/settle', { method: 'POST', headers: { Cookie: c.cookie }, body: { orderId: 'O0' } })).status, 403);
    assert.equal((await apiFetch('/api/a/analytics', { headers: { Cookie: c.cookie } })).status, 403);

    const speed = (user, scale) => apiFetch('/api/sim/speed', {
      method: 'POST', headers: { Cookie: user.cookie }, body: { scale },
    });
    for (const user of [a, b, d]) assert.equal((await speed(user, 2)).status, 403);
    const original = (await apiFetch('/api/snapshot', { headers: { Cookie: c.cookie } })).data.timeScale;
    try {
      for (const scale of [1, 2, 3]) {
        const result = await speed(c, scale);
        assert.equal(result.status, 200);
        assert.equal(result.data.timeScale, scale);
      }
      assert.equal((await speed(c, 4)).status, 400);
      assert.equal((await apiFetch('/api/admin/users', { headers: { Cookie: c.cookie } })).status, 403);
    } finally {
      await speed(c, original);
    }

    // role_b: allowed on /api/d/d1-overview & /api/settle/pending, 403 on /api/cost/param & /api/orders/new
    assert.equal((await apiFetch('/api/d/d1-overview', { headers: { Cookie: d.cookie } })).status, 200);
    assert.equal((await apiFetch('/api/settle/pending', { headers: { Cookie: d.cookie } })).status, 200);
    assert.equal((await apiFetch('/api/cost/param', { method: 'POST', headers: { Cookie: d.cookie }, body: {} })).status, 403);
    assert.equal((await apiFetch('/api/orders/new', { method: 'POST', headers: { Cookie: d.cookie }, body: {} })).status, 403);
  });

  it('allows super admin across all role & SUPER endpoints', async () => {
    const sup = await loginAdmin('admin', 'admin123');
    adminCookies.push(sup.cookie);

    const meRes = await apiFetch('/api/admin/auth/me', { headers: { Cookie: sup.cookie } });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.data.authenticated, true);
    assert.equal(meRes.data.user.isSuper, true);

    for (const path of [
      '/api/admin/users',
      '/api/admin/debug/snapshot',
      '/api/a/analytics',
      '/api/d/d1-overview',
      '/api/capacity',
    ]) {
      const res = await apiFetch(path, { headers: { Cookie: sup.cookie } });
      assert.equal(res.status, 200, `expected 200 for super admin on ${path}, got ${res.status}`);
    }
  });

  it('isolates admin auth sessions from miniapp endpoints and vice versa', async () => {
    const sup = await loginAdmin('admin', 'admin123');
    adminCookies.push(sup.cookie);

    const miniToken = await loginMiniapp('18000006521', '123456');
    miniappTokens.push(miniToken);

    // Miniapp session works on /api/miniapp/me
    const okMini = await apiFetch('/api/miniapp/me', {
      headers: { Authorization: `Bearer ${miniToken}` },
    });
    assert.equal(okMini.status, 200);

    // Admin cookie cannot authenticate /api/miniapp/me
    const adminToMini = await apiFetch('/api/miniapp/me', {
      headers: { Cookie: sup.cookie },
    });
    assert.equal(adminToMini.status, 401);

    // Miniapp bearer token cannot authenticate admin endpoints
    const miniToAdmin = await apiFetch('/api/a/analytics', {
      headers: { Authorization: `Bearer ${miniToken}` },
    });
    assert.equal(miniToAdmin.status, 401);

    const miniToAdminMe = await apiFetch('/api/admin/auth/me', {
      headers: { Authorization: `Bearer ${miniToken}` },
    });
    assert.equal(miniToAdminMe.status, 200);
    assert.equal(miniToAdminMe.data.authenticated, false);
  });

  it('serves static pages, role redirects, and same-origin /api/stream SSE on unified port 5180', async () => {
    const homeRes = await fetch(`${API_BASE}/`);
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get('content-type') || '', /text\/html/);
    await homeRes.body?.cancel();

    const miniRes = await fetch(`${API_BASE}/miniapp`);
    assert.equal(miniRes.status, 200);
    assert.match(miniRes.headers.get('content-type') || '', /text\/html/);
    await miniRes.body?.cancel();

    const redirectRes = await fetch(`${API_BASE}/a`, { redirect: 'manual' });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.get('location'), '/?role=A');

    const jsRes = await fetch(`${API_BASE}/src/streamBus.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /text\/javascript/);
    await jsRes.body?.cancel();

    const sup = await loginAdmin('admin', 'admin123');
    adminCookies.push(sup.cookie);
    const ac = new AbortController();
    const sseRes = await fetch(`${API_BASE}/api/stream`, {
      headers: { Cookie: sup.cookie },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.ok(chunk.includes('data: '), `expected SSE data frame, got: ${chunk}`);
    ac.abort();
  });
});
