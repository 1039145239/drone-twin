const { randomInt } = require('node:crypto');
const { AppError } = require('./errors');
const { authKey, getLocalEntry, setLocalEntry, deleteLocalEntry, withAuthStore } = require('./auth_store');

const CODE_TTL_MS = 5 * 60 * 1000;
const CONSUME_CODE = `
local code = redis.call('GET', KEYS[1])
if not code then return -1 end
if code ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1`;

async function issueVerificationCode(phone, purpose) {
  const key = authKey(`code:${purpose}`, phone);
  const code = String(randomInt(100000, 1000000));
  await withAuthStore(
    (redis) => redis.set(key, code, 'PX', CODE_TTL_MS),
    () => setLocalEntry(key, { code, expiresAt: Date.now() + CODE_TTL_MS })
  );
  return code;
}

async function consumeVerificationCode(phone, purpose, inputCode) {
  const key = authKey(`code:${purpose}`, phone);
  const code = String(inputCode || '').trim();
  const result = await withAuthStore(
    (redis) => redis.eval(CONSUME_CODE, 1, key, code),
    () => {
      const entry = getLocalEntry(key);
      if (!entry) return -1;
      if (entry.code !== code) return 0;
      deleteLocalEntry(key);
      return 1;
    }
  );
  if (result === -1) throw new AppError('验证码已过期或尚未发送，请重新获取');
  if (result !== 1) throw new AppError('验证码错误');
}

module.exports = { CODE_TTL_MS, issueVerificationCode, consumeVerificationCode };
