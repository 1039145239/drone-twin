const { logger } = require('./logger');

const log = logger.child({ module: 'redis' });
const DEFAULT_URL = 'redis://127.0.0.1:6379';
let connection;

async function startRedis() {
  if (process.env.REDIS_ENABLED !== 'true' || connection) return;

  let client;
  try {
    const url = process.env.REDIS_URL || DEFAULT_URL;
    const { protocol } = new URL(url);
    if (protocol !== 'redis:' && protocol !== 'rediss:') {
      throw new Error('REDIS_URL must use redis:// or rediss://');
    }
    const Redis = require('ioredis');
    client = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      connectTimeout: 1500,
      commandTimeout: 1500,
      maxRetriesPerRequest: 0,
      retryStrategy: (attempt) => Math.min(attempt * 250, 5000),
    });
    connection = client;

    let ready = false;
    client.on('ready', () => {
      ready = true;
      log.info('Redis ready');
    });
    client.on('close', () => {
      if (ready && connection === client) log.warn('Redis connection lost');
      ready = false;
    });
    client.on('error', (err) => log.debug({ err }, 'Redis connection error'));

    await client.connect();
  } catch (err) {
    if (!client) log.warn({ err }, 'Redis configuration is invalid');
    else if (connection === client) log.warn({ err }, 'Redis initial connection failed');
  }
}

function getRedis() {
  return connection?.status === 'ready' ? connection : null;
}

function closeRedis() {
  const client = connection;
  connection = undefined;
  client?.disconnect();
}

module.exports = { startRedis, getRedis, closeRedis };
