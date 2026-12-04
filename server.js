const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 5180);
const API_PORT = Number(process.env.API_PORT || 5181);

const MIME = {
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

function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  } catch {
    return send(res, 400, 'bad request');
  }
  if (urlPath === '/') urlPath = '/index.html';
  const legacyRoleMatch = urlPath.match(/^\/([abcdABCD])\/?$/);
  if (legacyRoleMatch) {
    res.writeHead(302, { Location: '/?role=' + legacyRoleMatch[1].toUpperCase(), 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (urlPath === '/miniapp' || urlPath === '/miniapp/') urlPath = '/miniapp.html';

  // /api/* 反向代理到后端，页面与接口同源（避免 CORS 与端口切换）
  if (urlPath.startsWith('/api')) {
    const hostHdr = String(req.headers.host || '');
    if (urlPath === '/api/stream' && /^(127\.0\.0\.1|localhost):5180$/i.test(hostHdr)) {
      return send(res, 410, 'stream moved to direct port 5181');
    }
    const proxyReq = http.request(
      { host: '127.0.0.1', port: API_PORT, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${API_PORT}` } },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('API 未启动（127.0.0.1:' + API_PORT + '）');
    });
    req.on('aborted', () => proxyReq.destroy());
    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });
    req.pipe(proxyReq);
    return;
  }

  // 先找项目根目录，找不到再找 public/（静态资源都放 public 下）
  const candidates = [path.join(ROOT, urlPath), path.join(ROOT, 'public', urlPath)];

  const tryNext = (idx) => {
    if (idx >= candidates.length) return send(res, 404, 'not found: ' + urlPath);
    const filePath = candidates[idx];
    if (!filePath.startsWith(ROOT)) return send(res, 403, 'forbidden');

    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) return tryNext(idx + 1);
      const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      fs.createReadStream(filePath).pipe(res);
    });
  };

  tryNext(0);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[drone-twin] running at http://127.0.0.1:${PORT}`);
});
