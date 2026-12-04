const fs = require('node:fs');
const nodePath = require('node:path');

const ROOT = nodePath.resolve(__dirname, '../..');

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
  const headers = {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Cache-Control': 'no-store',
  };
  if (origin) {
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
  }
  return headers;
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

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(chunks));
    req.on('error', reject);
  });
}

function parseJsonChunks(chunks) {
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function serveStatic(req, res, rawPath) {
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
  const distDir = nodePath.resolve(ROOT, 'dist');
  const bases = fs.existsSync(distDir)
    ? [distDir, ROOT, nodePath.resolve(ROOT, 'public')]
    : [ROOT, nodePath.resolve(ROOT, 'public')];
  const candidates = bases.map((base) => ({ base, filePath: nodePath.resolve(base, rel) }));
  const tryNext = (idx) => {
    if (idx >= candidates.length) return sendText(res, 404, 'not found: ' + urlPath);
    const { base, filePath } = candidates[idx];
    if (filePath !== base && !filePath.startsWith(base + nodePath.sep)) {
      return sendText(res, 403, 'forbidden');
    }
    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) return tryNext(idx + 1);
      const type = STATIC_MIME[nodePath.extname(filePath).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(filePath).pipe(res);
    });
  };
  tryNext(0);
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
};
