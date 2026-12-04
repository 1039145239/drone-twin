const pino = require('pino');

const protectedKeys = [
  'password', 'oldPassword', 'newPassword', 'password_hash', 'hintPassword', 'demoPassword',
  'token', 'cookie', 'authorization', '["set-cookie"]', 'idCard', 'demoCode',
];
const paths = ['', '*.', '*.*.', '*.*.*.'].flatMap((prefix) =>
  protectedKeys.map((key) => key.startsWith('[') ? prefix.replace(/\.$/, '') + key : prefix + key)
);

function createLogger(destination) {
  const level = process.env.LOG_LEVEL;
  return pino({
    level: Object.hasOwn(pino.levels.values, level) || level === 'silent' ? level : 'info',
    redact: { paths, censor: '[REDACTED]' },
    serializers: {
      err(error) {
        if (!error) return undefined;
        // Driver errors can embed SQL, values and credentials in message and extra properties.
        const header = error instanceof Error ? Error.prototype.toString.call(error) + '\n' : '';
        const trace = header && typeof error.stack === 'string' && error.stack.startsWith(header)
          ? error.stack.slice(header.length) : '';
        return {
          type: error.constructor?.name || 'Error',
          code: typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : undefined,
          errno: Number.isInteger(error.errno) ? error.errno : undefined,
          stack: trace ? trace.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 12).join('\n') : undefined,
        };
      },
    },
  }, destination);
}

const logger = createLogger();
module.exports = { logger, createLogger };
