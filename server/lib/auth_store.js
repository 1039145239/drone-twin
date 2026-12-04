const { createHash } = require('node:crypto');
const { AppError } = require('./errors');
const { logger } = require('./logger');
const { getRedis } = require('./redis');

const log = logger.child({ module: 'auth-store' });
const entries = new Map();
let sweepAt = 0;

function authKey(scope, value) {
  const digest = createHash('sha256').update(value).digest('hex');
  return `drone-twin:auth:${scope}:${digest}`;
}

function getLocalEntry(key, now = Date.now()) {
  const entry = entries.get(key);
  if (entry?.expiresAt > now) return entry;
  entries.delete(key);
}

function setLocalEntry(key, entry, now = Date.now()) {
  if (now >= sweepAt) {
    sweepAt = now + 60_000;
    for (const [storedKey, stored] of entries) {
      if (stored.expiresAt <= now) entries.delete(storedKey);
    }
  }
  entries.set(key, entry);
}

function deleteLocalEntry(key) {
  entries.delete(key);
}

async function withAuthStore(redisOperation, localOperation) {
  if (process.env.REDIS_ENABLED !== 'true') return localOperation();
  const redis = getRedis();
  if (redis) {
    try {
      return await redisOperation(redis);
    } catch (err) {
      log.warn({ err }, 'Redis authentication operation failed');
    }
  }
  throw new AppError('认证服务暂不可用，请稍后再试', 503);
}

module.exports = { authKey, getLocalEntry, setLocalEntry, deleteLocalEntry, withAuthStore };
