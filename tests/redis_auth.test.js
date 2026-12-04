const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withAuthAttemptLimit, limitVerificationSend, requestIp } = require('../server/middleware/rate_limit');
const { issueVerificationCode, consumeVerificationCode } = require('../server/lib/verification_codes');

function useEnvironment(t, name, value) {
  const original = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  });
}

function response() {
  return { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
}

const request = (address, headers = {}) => ({ socket: { remoteAddress: address }, headers });

test('auth attempts reserve account capacity across IPs and release successful attempts', async (t) => {
  useEnvironment(t, 'REDIS_ENABLED', 'false');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const res = response();
  const attempt = (address, run) => withAuthAttemptLimit(request(address), res, 'unit-login', 'alice', run);
  for (let i = 0; i < 6; i++) {
    assert.equal(await attempt('192.0.2.1', async () => 'success'), 'success');
  }
  const fail = async () => { throw Object.assign(new Error('wrong credential'), { statusCode: 401 }); };
  const failed = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => attempt(`192.0.2.${i + 2}`, fail)));
  assert.deepEqual(failed.map((item) => item.reason.statusCode), [401, 401, 401, 401, 401, 429]);
  assert.equal(res.headers['Retry-After'], 900);
  now += 15 * 60 * 1000;
  assert.equal(await attempt('192.0.2.1', async () => 'success'), 'success');
});

test('auth attempts enforce an IP ceiling across accounts and ignore untrusted forwarding', async (t) => {
  useEnvironment(t, 'REDIS_ENABLED', 'false');
  useEnvironment(t, 'TRUST_PROXY', 'true');
  const address = '192.0.2.20';
  const req = request(address, { 'x-real-ip': '198.51.100.7' });
  assert.equal(requestIp(req), address);
  assert.equal(requestIp(request('127.0.0.1', { 'x-real-ip': '198.51.100.7' })), '198.51.100.7');
  assert.equal(requestIp(request('127.0.0.1', { 'x-real-ip': '198.51.100.7, 198.51.100.8' })), '127.0.0.1');

  const fail = async () => { throw Object.assign(new Error('missing account'), { statusCode: 404 }); };
  for (let i = 0; i < 30; i++) {
    await assert.rejects(withAuthAttemptLimit(req, response(), 'unit-ip', `account-${i}`, fail), { statusCode: 404 });
  }
  await assert.rejects(withAuthAttemptLimit(req, response(), 'unit-ip', 'another-account', fail), { statusCode: 429 });
});

test('verification codes are scoped, expire and can be consumed only once in offline mode', async (t) => {
  useEnvironment(t, 'REDIS_ENABLED', 'false');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const phone = '18000001234';
  const code = await issueVerificationCode(phone, 'login');
  assert.match(code, /^\d{6}$/);
  await assert.rejects(consumeVerificationCode(phone, 'reset', code), /已过期/);
  await assert.rejects(consumeVerificationCode(phone, 'login', '000000'), /验证码错误/);
  const uses = await Promise.allSettled([
    consumeVerificationCode(phone, 'login', code),
    consumeVerificationCode(phone, 'login', code),
  ]);
  assert.equal(uses.filter((item) => item.status === 'fulfilled').length, 1);
  const reset = await issueVerificationCode(phone, 'reset');
  now += 5 * 60 * 1000;
  await assert.rejects(consumeVerificationCode(phone, 'reset', reset), /已过期/);
});

test('sends are limited across IPs and a configured outage does not switch to local storage', async (t) => {
  useEnvironment(t, 'REDIS_ENABLED', 'false');
  const res = response();
  const phone = '18000004321';
  await limitVerificationSend(request('192.0.2.10'), res, phone);
  await assert.rejects(limitVerificationSend(request('192.0.2.11'), res, phone), { statusCode: 429 });
  assert.equal(res.headers['Retry-After'], 60);
  process.env.REDIS_ENABLED = 'true';
  await assert.rejects(issueVerificationCode(phone, 'login'), { statusCode: 503 });
  await assert.rejects(withAuthAttemptLimit(request('192.0.2.12'), res, 'unit-outage', 'alice', () => {
    assert.fail('credentials should not be checked without the configured limit store');
  }), { statusCode: 503 });
});
