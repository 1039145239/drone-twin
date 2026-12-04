const { createHash, randomUUID } = require('node:crypto');
const { dayKey } = require('../order_reporting');
const { logger } = require('./logger');
const redisService = require('./redis');

const log = logger.child({ module: 'report-cache' });
const REPORT_TTL_MS = 5_000;
const source = [
  process.env.DB_HOST || '127.0.0.1',
  Number(process.env.DB_PORT || 3306),
  process.env.DB_NAME || 'drone_twin',
];
const namespace = `drone-twin:reports:v1:${createHash('sha256').update(JSON.stringify(source)).digest('hex').slice(0, 16)}`;
const GENERATION_KEY = `${namespace}:generation`;

const STORE_IF_CURRENT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1`;

let pendingInvalidation;

async function flushInvalidation(redis) {
  const pending = pendingInvalidation;
  if (!pending) return true;
  try {
    await redis.set(GENERATION_KEY, randomUUID());
    if (pendingInvalidation === pending) pendingInvalidation = undefined;
    return !pendingInvalidation;
  } catch (err) {
    log.warn({ err }, 'report cache invalidation failed');
    return false;
  }
}

async function invalidateReports() {
  if (process.env.REDIS_ENABLED !== 'true') return;
  pendingInvalidation = Symbol();
  const redis = redisService.getRedis();
  if (redis) await flushInvalidation(redis);
}

async function readReport(report, parameters, load) {
  if (process.env.REDIS_ENABLED !== 'true') return load();
  const redis = redisService.getRedis();
  if (!redis) return load();

  const entries = Object.entries(parameters).sort(([left], [right]) => left.localeCompare(right));
  if (entries.some(([, value]) => !Number.isFinite(value))) return load();
  if (pendingInvalidation && !(await flushInvalidation(redis))) return load();

  const started = Date.now();
  const key = `${namespace}:${dayKey(new Date(started))}:${report}:${JSON.stringify(entries)}`;
  let generation;
  try {
    let cached;
    [generation, cached] = await redis.mget(GENERATION_KEY, key);
    if (!generation) {
      const first = randomUUID();
      if (await redis.set(GENERATION_KEY, first, 'NX') === 'OK') {
        generation = first;
        cached = null;
      } else {
        [generation, cached] = await redis.mget(GENERATION_KEY, key);
      }
    }
    const entry = cached && JSON.parse(cached);
    if (!pendingInvalidation && generation && entry?.generation === generation && entry.value && typeof entry.value === 'object') {
      return entry.value;
    }
  } catch (err) {
    log.warn({ err, report }, 'report cache read failed');
    return load();
  }

  const value = await load();
  const ttl = REPORT_TTL_MS - (Date.now() - started);
  if (generation && !pendingInvalidation && ttl > 0) {
    try {
      await redis.eval(STORE_IF_CURRENT, 2, GENERATION_KEY, key, generation, JSON.stringify({ generation, value }), ttl);
    } catch (err) {
      log.warn({ err, report }, 'report cache write failed');
    }
  }
  return value;
}

module.exports = { readReport, invalidateReports };
