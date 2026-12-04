const fs = require('node:fs');
const nodePath = require('node:path');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { pipeline } = require('node:stream/promises');
const { AppError, errorResponse } = require('../lib/errors');

const ROOT = nodePath.resolve(__dirname, '../..');
const DIST = nodePath.join(ROOT, 'dist');
const PUBLIC = nodePath.join(ROOT, 'public');
const ENTRY_PAGES = new Set(['index.html', 'miniapp.html', 'debug.html']);
const LEGACY_DIRS = new Set(['data', 'src', 'shared']);
const DEFAULT_BODY_LIMIT = 1024 * 1024;

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.hdr': 'application/octet-stream',
  '.woff2': 'font/woff2',
};

function corsHeaders(req) {
  const origin = req?.headers?.origin;
  const headers = { Vary: 'Origin', 'Cache-Control': 'no-store' };
  const allowlist = (process.env.CORS_ALLOWED_ORIGINS || '').split(',').map((value) => value.trim());
  if (!/^https?:\/\//.test(origin || '') || !allowlist.includes(origin)) return headers;
  return {
    ...headers,
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,HEAD,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Expose-Headers': 'X-Request-Id, Retry-After',
  };
}

function json(res, code, data, req = res._req) {
  const body = JSON.stringify(data);
  res.writeHead(code, { ...corsHeaders(req), 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendText(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readRawBody(req, maxBytes = DEFAULT_BODY_LIMIT) {
  const tooLarge = new AppError('请求体超过大小限制', 413, { code: 'PAYLOAD_TOO_LARGE' });
  if (Number(req.headers['content-length']) > maxBytes) return Promise.reject(tooLarge);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function onData(chunk) {
      size += chunk.length;
      if (size <= maxBytes) {
        chunks.push(chunk);
        return;
      }
      req.off('data', onData);
      req.pause();
      reject(tooLarge);
    }
    req.on('data', onData);
    req.once('end', () => resolve(chunks));
    req.once('error', reject);
  });
}

function parseJsonChunks(chunks) {
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError('请求体必须是有效的 JSON', 400, { code: 'INVALID_JSON' });
  }
}

function withRequestContext(handler, logger) {
  return async (req, res) => {
    const startedAt = performance.now();
    req.requestId = randomUUID();
    res._req = req;
    res.setHeader('X-Request-Id', req.requestId);
    const log = logger.child({ requestId: req.requestId, method: req.method });
    res.once('close', () => {
      log.info({
        path: req.path,
        statusCode: res.headersSent ? res.statusCode : 499,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        userId: req.userId ?? null,
        aborted: !res.writableFinished,
      }, 'request completed');
    });
    try {
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        throw new AppError('请求地址无效', 400, { code: 'INVALID_URL' });
      }
      req.path = url.pathname;
      await handler(req, res, url);
    } catch (err) {
      const { status, body } = errorResponse(err, req.requestId);
      if (status >= 500 && !(err?.code === 'ERR_STREAM_PREMATURE_CLOSE' && res.destroyed)) {
        log.error({ err, path: req.path, userId: req.userId ?? null }, 'request failed');
      }
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (status === 413) res.setHeader('Connection', 'close');
      json(res, status, body);
    }
  };
}

function isInside(base, file) {
  const relative = nodePath.relative(base, file);
  return relative && relative !== '..' && !relative.startsWith('..' + nodePath.sep) && !nodePath.isAbsolute(relative);
}

async function resolveStatic(base, rel) {
  const file = nodePath.resolve(base, rel);
  if (!isInside(base, file)) return null;
  try {
    const [resolvedBase, resolvedFile] = await Promise.all([fs.promises.realpath(base), fs.promises.realpath(file)]);
    if (!isInside(resolvedBase, resolvedFile)) return null;
    const stat = await fs.promises.stat(resolvedFile);
    return stat.isFile() ? { file: resolvedFile, stat } : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function serveStatic(req, res, rawPath) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(rawPath);
  } catch {
    return sendText(res, 400, 'bad request');
  }
  if (urlPath === '/') urlPath = '/index.html';
  const legacyRoleMatch = urlPath.match(/^\/([abcdABCD])\/?$/);
  if (legacyRoleMatch) {
    res.writeHead(302, { Location: '/?role=' + legacyRoleMatch[1].toUpperCase(), 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (urlPath === '/miniapp' || urlPath === '/miniapp/') urlPath = '/miniapp.html';

  const rel = urlPath.replace(/^\/+/, '');
  if (/[\\:\x00-\x1f]/.test(rel) || rel.split('/').some((part) => part.startsWith('.'))) {
    return sendText(res, 403, 'forbidden');
  }
  const candidates = [[DIST, rel], [PUBLIC, rel.startsWith('public/') ? rel.slice(7) : rel]];
  const slash = rel.indexOf('/');
  if (ENTRY_PAGES.has(rel)) candidates.push([ROOT, rel]);
  if (slash > 0 && LEGACY_DIRS.has(rel.slice(0, slash))) {
    candidates.push([nodePath.join(ROOT, rel.slice(0, slash)), rel.slice(slash + 1)]);
  }
  for (const [base, filePath] of candidates) {
    const candidate = await resolveStatic(base, filePath);
    if (!candidate) continue;
    const ext = nodePath.extname(filePath).toLowerCase();
    const immutable = base === DIST && /^assets\/.+-[\w-]{8}\.[a-z\d]+$/i.test(filePath);
    const etag = `W/"${candidate.stat.size.toString(16)}-${Math.trunc(candidate.stat.mtimeMs).toString(16)}"`;
    const cache = ext === '.html' ? 'no-cache' : immutable
      ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate';
    const headers = { 'Cache-Control': cache, ETag: etag };
    const tags = String(req.headers['if-none-match'] || '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    if (tags.includes('*') || tags.includes(etag.slice(2))) {
      res.writeHead(304, headers);
      return res.end();
    }
    // Open before committing the status, allowing filesystem errors to use the global error handler.
    const handle = req.method === 'HEAD' ? null : await fs.promises.open(candidate.file);
    res.writeHead(200, {
      ...headers,
      'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
      'Content-Length': candidate.stat.size,
    });
    if (!handle) return res.end();
    return pipeline(handle.createReadStream(), res);
  }
  if (urlPath === '/favicon.ico') {
    res.writeHead(204, { 'Cache-Control': 'public, max-age=300' });
    return res.end();
  }
  return sendText(res, 404, 'not found: ' + urlPath);
}

module.exports = {
  ROOT,
  STATIC_MIME,
  corsHeaders,
  json,
  sendText,
  readRawBody,
  parseJsonChunks,
  serveStatic,
  withRequestContext,
};
