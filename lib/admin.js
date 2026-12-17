/**
 * 本机 EA2A Key 管理入口：自包含管理页面与 JSON API。
 *
 * 路径见 README；API 需要 Authorization: Bearer <adminKeyEnv 的值>。
 * 仅在明确配置的 admin 模式启动；不注册工具，不向 Agent 暴露管理能力。
 */

import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import { acquireKeyStore } from './ea2a-keys.js';
import {
  bearerOf, httpError, isJsonContentType, readBody, sameToken, sendJson, sendText,
} from './http.js';

function pageOf() {
  return readFileSync(new URL('./admin.html', import.meta.url), 'utf8');
}

function pathSegmentsOf(url) {
  const pathname = String(url || '/').split('?')[0];
  const raw = pathname.split('/').filter(Boolean);
  try {
    return raw.map((part) => decodeURIComponent(part));
  } catch (error) {
    throw httpError(400, 'bad_request', 'invalid url encoding');
  }
}

async function jsonBodyOf(req, cfg) {
  if (!isJsonContentType(req.headers['content-type'])) {
    throw httpError(415, 'unsupported_media_type', 'content-type must be application/json');
  }
  const raw = await readBody(req, cfg.maxBodyBytes);
  let body;
  try {
    body = JSON.parse(raw || '{}');
  } catch (error) {
    throw httpError(400, 'bad_request', 'invalid JSON body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'bad_request', 'request body must be a JSON object');
  }
  return body;
}

function fieldsOf(body, allowed) {
  for (const field of Object.keys(body)) {
    if (allowed.indexOf(field) < 0) throw httpError(400, 'bad_request', 'unknown field: ' + field);
  }
}

function nameOf(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw httpError(400, 'bad_request', 'name must be a string, got ' + JSON.stringify(value));
  }
  return value;
}

function requireAdmin(req, cfg) {
  const expected = process.env[cfg.adminKeyEnv];
  if (!expected) {
    throw httpError(503, 'key_missing', 'admin key is not set: environment variable ' + cfg.adminKeyEnv + ' is empty');
  }
  if (!sameToken(expected, bearerOf(req))) {
    throw httpError(401, 'unauthorized', 'unauthorized: missing or invalid admin key');
  }
}

function methodNotAllowed(res, allow, method) {
  res.setHeader('allow', allow);
  sendJson(res, 405, {
    ok: false,
    code: 'method_not_allowed',
    error: 'method ' + String(method || '') + ' not allowed; expected ' + allow,
  });
}

export function applyAdmin(ctx, cfg) {
  const { store, release } = acquireKeyStore(cfg.keyFile, ctx.logger);
  const page = pageOf();
  const logger = ctx.logger || {};
  const warn = (line) => { if (typeof logger.warn === 'function') logger.warn(line); };
  const info = (line) => { if (typeof logger.info === 'function') logger.info(line); };

  const handle = async (req, res) => {
    const segments = pathSegmentsOf(req.url);
    const method = String(req.method || '').toUpperCase();

    if (segments.length === 0 || (segments.length === 1 && (segments[0] === 'admin' || segments[0] === 'index.html'))) {
      if (method !== 'GET') {
        methodNotAllowed(res, 'GET', method);
        return;
      }
      sendText(res, 200, page, 'text/html; charset=utf-8', {
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
      });
      return;
    }
    if (segments.length === 2 && segments[0] === 'api' && segments[1] === 'health') {
      if (method !== 'GET') {
        methodNotAllowed(res, 'GET', method);
        return;
      }
      sendJson(res, 200, { ok: true, service: 'connect-ea2a-admin' });
      return;
    }
    if (segments[0] !== 'api' || segments[1] !== 'ea2a' || segments[2] !== 'keys') {
      throw httpError(404, 'not_found', 'not found');
    }

    requireAdmin(req, cfg);
    if (segments.length === 3) {
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, keys: store.list() });
        return;
      }
      if (method !== 'POST') {
        methodNotAllowed(res, 'GET, POST', method);
        return;
      }
      const body = await jsonBodyOf(req, cfg);
      fieldsOf(body, ['name', 'sessions']);
      const name = nameOf(body.name);
      const made = store.create(name === undefined ? '' : name, body.sessions);
      sendJson(res, 201, { ok: true, key: made.key, token: made.token });
      return;
    }
    if (segments.length === 4) {
      const id = segments[3];
      if (method === 'PATCH') {
        const body = await jsonBodyOf(req, cfg);
        fieldsOf(body, ['name', 'sessions']);
        const name = nameOf(body.name);
        if (name === undefined && body.sessions === undefined) {
          throw httpError(400, 'bad_request', 'name or sessions is required');
        }
        const updated = store.update(id, { name, sessions: body.sessions });
        if (!updated) throw httpError(404, 'not_found', 'key not found: ' + id);
        sendJson(res, 200, { ok: true, key: updated });
        return;
      }
      if (method === 'DELETE') {
        const removed = store.remove(id);
        if (!removed) throw httpError(404, 'not_found', 'key not found: ' + id);
        sendJson(res, 200, { ok: true, id: removed.id });
        return;
      }
      methodNotAllowed(res, 'PATCH, DELETE', method);
      return;
    }
    if (segments.length === 5 && segments[3] && (segments[4] === 'enable' || segments[4] === 'disable')) {
      if (method !== 'POST') {
        methodNotAllowed(res, 'POST', method);
        return;
      }
      const updated = store.setEnabled(segments[3], segments[4] === 'enable');
      if (!updated) throw httpError(404, 'not_found', 'key not found: ' + segments[3]);
      sendJson(res, 200, { ok: true, key: updated });
      return;
    }
    throw httpError(404, 'not_found', 'not found');
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = Number(error && error.status) || 500;
      const code = String((error && error.code) || 'internal_error');
      const message = String((error && error.message) || error);
      if (status >= 500) warn('connect admin request failed: ' + message);
      if (res.headersSent) {
        try { res.end(); } catch (closeError) { /* 响应已关闭 */ }
        return;
      }
      sendJson(res, status, {
        ok: false,
        code,
        error: status === 500 && code === 'internal_error' ? 'internal error: ' + message : message,
      });
    });
  });
  server.maxConnections = 64;
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;

  ctx.effect(() => () => {
    release();
    return new Promise((resolve) => {
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      } catch (error) {
        resolve();
      }
    });
  });
  server.on('error', (error) => {
    warn('connect admin server failed: ' + String((error && error.message) || error));
  });
  server.listen(cfg.listenPort, cfg.listenHost, () => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : cfg.listenPort;
    info('connect admin listening: host=' + cfg.listenHost + ' port=' + boundPort + ' file=' + cfg.keyFile);
    if (!process.env[cfg.adminKeyEnv]) {
      warn('connect admin key is not set: environment variable ' + cfg.adminKeyEnv + ' is empty; management requests return 503');
    }
  });
}
