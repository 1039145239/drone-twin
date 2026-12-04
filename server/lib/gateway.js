const Fastify = require('fastify');
const cors = require('@fastify/cors');
const compress = require('@fastify/compress');
const staticFiles = require('@fastify/static');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { AppError, errorResponse } = require('./errors');
const { DIST, serveStatic } = require('../middleware/static_files');

const BODY_LIMIT = 1024 * 1024;
const corsMethods = 'GET,HEAD,POST,PATCH,DELETE,OPTIONS';
const corsHeaders = 'Content-Type,Authorization';

function staticContentType(reply, file) {
  if (/\.m?js$/i.test(file)) reply.type('text/javascript; charset=utf-8');
}

function clientErrorHandler(log, err, socket) {
  const requestId = randomUUID();
  log.warn({ err, requestId }, 'HTTP parser rejected a connection');
  if (!socket.writable || err.code === 'ECONNRESET') return socket.destroy();
  const status = err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\nX-Request-Id: ${requestId}\r\n\r\n`);
}

function firstQueryValues(queryString) {
  const query = Object.create(null);
  for (const [key, value] of new URLSearchParams(queryString)) {
    if (!Object.hasOwn(query, key)) query[key] = value;
  }
  return query;
}

function parseBody(body) {
  if (body === undefined || body === '') return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new AppError('请求体必须是有效的 JSON', 400, { code: 'INVALID_JSON' });
  }
}

function createGateway({ log, allowedOrigins = [], bodyLimit = BODY_LIMIT, isStopping = () => false, registerRoutes }) {
  const origins = new Set(allowedOrigins);
  const app = Fastify({
    loggerInstance: log,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    bodyLimit,
    routerOptions: { querystringParser: firstQueryValues },
    clientErrorHandler: (err, socket) => clientErrorHandler(log, err, socket),
    frameworkErrors(error, request, reply) {
      const message = error.code === 'FST_ERR_BAD_URL' ? '请求地址无效' : '请求参数无效';
      return reply.header('X-Request-Id', request.id).header('Cache-Control', 'no-store').code(400)
        .send({ error: message, code: error.code === 'FST_ERR_BAD_URL' ? 'INVALID_URL' : 'VALIDATION_ERROR' });
    },
  });

  app.addHook('onRequest', async (request, reply) => {
    const req = request.raw;
    const res = reply.raw;
    const startedAt = performance.now();
    req.requestId = request.id;
    req.path = request.url.split('?', 1)[0];
    reply.header('X-Request-Id', request.id);
    if (req.path.startsWith('/api') || req.method === 'OPTIONS') reply.header('Cache-Control', 'no-store');
    res.once('close', () => {
      log.info({
        requestId: request.id, method: req.method, path: req.path,
        statusCode: res.headersSent ? res.statusCode : 499,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        userId: req.userId ?? null, aborted: !res.writableFinished,
      }, 'request completed');
    });
    if (isStopping()) {
      reply.header('Connection', 'close');
      throw new AppError('服务正在停止', 503);
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      error = new AppError('请求体超过大小限制', 413, { code: 'PAYLOAD_TOO_LARGE' });
    } else if (error.code === 'FST_ERR_CTP_INVALID_CONTENT_LENGTH') {
      error = new AppError('请求体长度无效', 400, { code: 'INVALID_BODY_LENGTH' });
    }
    const { status, body } = errorResponse(error, request.id);
    const req = request.raw;
    if (status >= 500) log.error({ err: error, requestId: request.id, path: req.path, userId: req.userId ?? null }, 'request failed');
    if (reply.raw.destroyed) return;
    if (status === 413) reply.header('Connection', 'close');
    reply.header('Cache-Control', 'no-store').code(status).send(body);
  });

  app.setNotFoundHandler((request, reply) => {
    const { method, path } = request.raw;
    // The CORS plugin answers permitted preflights; ordinary OPTIONS also retains its 204 response.
    if (method === 'OPTIONS') return reply.header('Vary', 'Origin').code(204).send();
    if (path.startsWith('/api') || method === 'POST') return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'not found', path });
    return reply.code(405).header('Cache-Control', 'no-store').send('method not allowed');
  });

  // Legacy clients may omit Content-Type or use text/plain for JSON. Fastify still enforces the byte cap.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string' }, (_request, payload, done) => done(null, payload));

  app.register(cors, {
    origin: (value, done) => done(null, origins.has(value)),
    credentials: true, methods: corsMethods, allowedHeaders: corsHeaders,
    exposedHeaders: 'X-Request-Id, Retry-After', strictPreflight: false,
  });
  app.register(compress, { globalDecompression: false, encodings: ['br', 'gzip', 'deflate'] });
  app.register(staticFiles, {
    root: DIST, serve: false, cacheControl: false, etag: false, acceptRanges: false, index: false,
    setHeaders: staticContentType,
  });
  app.register(async function routes(scope) {
    registerRoutes(scope);
    scope.get('/*', (request, reply) => request.raw.path.startsWith('/api')
      ? reply.callNotFound() : serveStatic(request, reply));
  });
  return app;
}

function takeOverResponse(reply) {
  for (const [name, value] of Object.entries(reply.getHeaders())) reply.raw.setHeader(name, value);
  reply.hijack();
}

module.exports = { createGateway, parseBody, takeOverResponse };
