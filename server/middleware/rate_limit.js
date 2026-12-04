const { isIP } = require('node:net');
const { AppError } = require('../lib/errors');
const { logger } = require('../lib/logger');
const { authKey, getLocalEntry, setLocalEntry, withAuthStore } = require('../lib/auth_store');

const log = logger.child({ module: 'auth-rate-limit' });
const MINUTE_MS = 60_000;
const AUTH_WINDOW_MS = 15 * MINUTE_MS;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const AUTH_FAILURES = new Set([400, 401, 403, 404, 429]);

const RESERVE = `
local retry = 0
for i, key in ipairs(KEYS) do
  local count = tonumber(redis.call('GET', key) or '0')
  local ttl = redis.call('PTTL', key)
  if count >= tonumber(ARGV[i * 2 - 1]) and ttl >= 0 then
    retry = math.max(retry, ttl, 1)
  end
end
local result = {retry}
if retry > 0 then return result end
for i, key in ipairs(KEYS) do
  redis.call('INCR', key)
  if redis.call('PTTL', key) < 0 then
    redis.call('PEXPIRE', key, ARGV[i * 2])
  end
  result[i + 1] = redis.call('PEXPIRETIME', key)
end
return result`;

// A completed attempt can release only the quota in the window it reserved.
const RELEASE = `
for i, key in ipairs(KEYS) do
  if redis.call('PEXPIRETIME', key) == tonumber(ARGV[i])
    and tonumber(redis.call('GET', key) or '0') > 0 then
    redis.call('DECR', key)
  end
end
return 1`;

function requestIp(req) {
  const peer = req?.socket?.remoteAddress || 'unknown';
  const forwarded = req?.headers?.['x-real-ip'];
  const address = process.env.TRUST_PROXY === 'true' && LOOPBACK.has(peer)
    && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer;
  const mapped = address.toLowerCase().replace(/^::ffff:/, '');
  return isIP(mapped) === 4 ? mapped : address.toLowerCase();
}

function reserveLocal(rules) {
  const now = Date.now();
  const current = rules.map(({ key }) => getLocalEntry(key, now));
  const retryMs = Math.max(0, ...rules.map(({ limit }, index) =>
    current[index]?.count >= limit ? current[index].expiresAt - now : 0
  ));
  if (retryMs > 0) return [retryMs];
  return [0, ...rules.map(({ key, windowMs }, index) => {
    const entry = current[index] || { count: 0, expiresAt: now + windowMs };
    entry.count++;
    setLocalEntry(key, entry, now);
    return entry.expiresAt;
  })];
}

async function reserve(res, rules) {
  const keys = rules.map(({ key }) => key);
  const args = rules.flatMap(({ limit, windowMs }) => [limit, windowMs]);
  const [retryMs, ...expirations] = await withAuthStore(
    (redis) => redis.eval(RESERVE, keys.length, ...keys, ...args),
    () => reserveLocal(rules)
  );
  if (retryMs > 0) {
    res?.setHeader('Retry-After', Math.ceil(retryMs / 1000));
    throw new AppError('操作过于频繁，请稍后再试', 429, { code: 'RATE_LIMITED' });
  }
  return { keys, expirations };
}

async function release({ keys, expirations }) {
  await withAuthStore(
    (redis) => redis.eval(RELEASE, keys.length, ...keys, ...expirations),
    () => {
      const now = Date.now();
      keys.forEach((key, index) => {
        const entry = getLocalEntry(key, now);
        if (entry?.expiresAt === expirations[index] && entry.count > 0) entry.count--;
      });
    }
  );
}

async function withReservedAttempt(res, rules, authenticate) {
  const reservation = await reserve(res, rules);
  let rejectedCredentials = false;
  try {
    return await authenticate();
  } catch (err) {
    rejectedCredentials = AUTH_FAILURES.has(err?.statusCode);
    throw err;
  } finally {
    if (!rejectedCredentials) {
      await release(reservation).catch((err) => log.debug({ err }, 'Authentication quota release failed'));
    }
  }
}

function withAuthAttemptLimit(req, res, scope, account, authenticate) {
  const rules = [{ key: authKey(`limit:${scope}:ip`, requestIp(req)), limit: 30, windowMs: AUTH_WINDOW_MS }];
  if (account) rules.push({ key: authKey(`limit:${scope}:account`, account), limit: 5, windowMs: AUTH_WINDOW_MS });
  return withReservedAttempt(res, rules, authenticate);
}

function withAdminAccountLimit(res, accountId, authenticate) {
  if (!accountId) return authenticate();
  const rule = { key: authKey('limit:admin-login:account', accountId), limit: 5, windowMs: AUTH_WINDOW_MS };
  return withReservedAttempt(res, [rule], authenticate);
}

async function limitVerificationSend(req, res, phone) {
  await reserve(res, [
    { key: authKey('limit:sms:cooldown', phone), limit: 1, windowMs: MINUTE_MS },
    { key: authKey('limit:sms:hour', phone), limit: 5, windowMs: 60 * MINUTE_MS },
    { key: authKey('limit:sms:ip', requestIp(req)), limit: 12, windowMs: 10 * MINUTE_MS },
  ]);
}

module.exports = { requestIp, withAuthAttemptLimit, withAdminAccountLimit, limitVerificationSend };
