const { realpath, stat } = require('node:fs/promises');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const DIST = path.join(ROOT, 'dist');
const PUBLIC = path.join(ROOT, 'public');
const ENTRY_PAGES = new Set(['index.html', 'miniapp.html', 'debug.html']);
const LEGACY_DIRS = new Set(['data', 'src', 'shared']);

function inside(base, file) {
  const relative = path.relative(base, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function findFile(base, rel) {
  const file = path.resolve(base, rel);
  if (!inside(base, file)) return null;
  try {
    const [resolvedBase, resolvedFile] = await Promise.all([realpath(base), realpath(file)]);
    if (!inside(resolvedBase, resolvedFile)) return null;
    const info = await stat(resolvedFile);
    return info.isFile() ? { resolvedBase, resolvedFile, info } : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function serveStatic(request, reply) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(request.raw.path);
  } catch {
    return reply.code(400).header('Cache-Control', 'no-store').send('bad request');
  }
  const role = urlPath.match(/^\/([abcdABCD])\/?$/)?.[1];
  if (role) return reply.header('Cache-Control', 'no-store').redirect('/?role=' + role.toUpperCase());
  if (urlPath === '/') urlPath = '/index.html';
  if (urlPath === '/miniapp' || urlPath === '/miniapp/') urlPath = '/miniapp.html';

  const rel = urlPath.replace(/^\/+/, '');
  if (/[\\:\x00-\x1f]/.test(rel) || rel.split('/').some((segment) => segment.startsWith('.'))) {
    return reply.code(403).header('Cache-Control', 'no-store').send('forbidden');
  }
  const candidates = [[DIST, rel], [PUBLIC, rel.startsWith('public/') ? rel.slice(7) : rel]];
  const [first] = rel.split('/');
  if (ENTRY_PAGES.has(rel)) candidates.push([ROOT, rel]);
  if (LEGACY_DIRS.has(first) && rel.length > first.length) {
    candidates.push([path.join(ROOT, first), rel.slice(first.length + 1)]);
  }

  for (const [base, name] of candidates) {
    const file = await findFile(base, name);
    if (!file) continue;
    const immutable = base === DIST && /^assets\/.+-[\w-]{8}\.[a-z\d]+$/i.test(name);
    const cache = /\.html$/i.test(name) ? 'no-cache' : immutable
      ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate';
    const { size, mtimeMs } = file.info;
    const etag = `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
    reply.header('Cache-Control', cache).header('ETag', etag).header('Vary', 'Origin, Accept-Encoding');
    const tags = (request.headers['if-none-match'] || '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    if (tags.includes('*') || tags.includes(etag.slice(2))) return reply.code(304).send();
    // Pass an encoded relative path because the plugin decodes the name when opening it.
    const filename = path.relative(file.resolvedBase, file.resolvedFile).split(path.sep).map(encodeURIComponent).join('/');
    return reply.sendFile(filename, file.resolvedBase);
  }
  if (urlPath === '/favicon.ico') return reply.code(204).header('Cache-Control', 'public, max-age=300').send();
  return reply.code(404).header('Cache-Control', 'no-store').send('not found: ' + urlPath);
}

module.exports = { DIST, serveStatic };
