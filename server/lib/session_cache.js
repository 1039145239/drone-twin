const { createHash, randomUUID } = require('node:crypto');
const { logger } = require('./logger');
const redisService = require('./redis');

const log = logger.child({ module: 'session-cache' });
const CACHE_LEASE_MS = 1000;
const source = [
  process.env.DB_HOST || '127.0.0.1',
  Number(process.env.DB_PORT || 3306),
  process.env.DB_NAME || 'drone_twin',
];
const namespace = `drone-twin:sessions:v1:${digest(JSON.stringify(source)).slice(0, 16)}`;
const HEX_TOKEN = /^[a-f0-9]{64}$/i;

const READ_SESSION = `
local version = redis.call('GET', KEYS[1])
if not version then
  version = ARGV[1]
  redis.call('SET', KEYS[1], version)
end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
return {version, redis.call('GET', KEYS[2]) or false, now}`;

// The lease starts before the MySQL read, including time spent waiting for the response.
const STORE_SESSION = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local ttl = tonumber(ARGV[3]) - now
if ttl <= 0 then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ttl)
return 1`;

const EVICT_SESSIONS = `
redis.call('SET', KEYS[1], ARGV[1])
for i = 2, #KEYS do redis.call('DEL', KEYS[i]) end
return 1`;

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeSessionToken(token) {
  return HEX_TOKEN.test(token) ? token.toLowerCase() : token;
}

function sessionKey(scope, token) {
  return HEX_TOKEN.test(token) ? `${namespace}:${scope}:token:${digest(normalizeSessionToken(token))}` : null;
}

function redisForSessions() {
  return process.env.REDIS_ENABLED === 'true' ? redisService.getRedis() : null;
}

async function readSession(scope, token, load) {
  const key = sessionKey(scope, token);
  const redis = key && redisForSessions();
  if (!redis) return load();

  const epochKey = `${namespace}:${scope}:epoch`;
  let epoch;
  let started;
  try {
    let cached;
    [epoch, cached, started] = await redis.eval(READ_SESSION, 2, epochKey, key, randomUUID());
    const user = cached && JSON.parse(cached);
    if (typeof user?.id === 'string' && user.id) return { token: normalizeSessionToken(token), user };
  } catch (err) {
    log.warn({ err, scope }, 'session cache read failed');
    return load();
  }

  const session = await load();
  if (session && session.remainingMs > 0) {
    const deadline = started + Math.min(CACHE_LEASE_MS, Math.floor(session.remainingMs));
    try {
      await redis.eval(STORE_SESSION, 2, epochKey, key, epoch, JSON.stringify(session.user), deadline);
    } catch (err) {
      log.warn({ err, scope }, 'session cache write failed');
    }
  }
  return session;
}

async function evictSessionCache(scope, tokens) {
  const redis = redisForSessions();
  if (!redis) return;
  const keys = [...new Set(tokens.map((token) => sessionKey(scope, token)).filter(Boolean))];
  try {
    await redis.eval(EVICT_SESSIONS, keys.length + 1, `${namespace}:${scope}:epoch`, ...keys, randomUUID());
  } catch (err) {
    log.warn({ err, scope }, 'session cache eviction failed');
  }
}

module.exports = { readSession, evictSessionCache, normalizeSessionToken };
