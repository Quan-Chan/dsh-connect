/**
 * DSH 侧的 EA2A 接收入口：鉴权 Key 表，按 to.sessionId 把消息投给指定 DSH 会话。
 *
 * 路径：GET /api/health、POST /api/ea2a/message（EA2A v1）。
 * 不变量：当前没有启用 Key 时免鉴权（忽略 Authorization，跳过范围判定）；有启用 Key 时先判 Key 范围再判会话存在；
 * 同去重键的在途请求共用一次投递；免鉴权用独立匿名命名空间；投递成功后才记入去重表；
 * 只有真实 Key 请求更新 lastUsedAt；令牌、摘要、消息正文不进入日志。
 */

import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { acquireKeyStore } from './ea2a-keys.js';
import {
  bearerOf, httpError, isJsonContentType, readBody, sendJson,
} from './http.js';

const EA2A_RECEIVE_PATH = '/api/ea2a/message';
const EA2A_FIELDS = ['version', 'id', 'from', 'to', 'text', 'images', 'replyTo', 't'];
const EA2A_FROM_FIELDS = ['instance', 'agent', 'name', 'about'];
const EA2A_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_TEXT_CHARS = 64 * 1024;
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGES_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_ABOUT_CHARS = 300;
const UNKNOWN_AGENT_NAME = '未知的外部 Agent';
const DEFAULT_SEEN_LIMIT = 1000;
const UNAUTHENTICATED_WARNING = 'connect receive EA2A is unauthenticated: no enabled EA2A key; '
  + 'configure an API Key through connect-admin first';

/** 信封校验错误：沿用此前接收入口的 code，便于既有调用方区分。 */
function invalidEnvelope(message) {
  return httpError(400, 'invalid_envelope', message);
}

function describe(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch (error) {
    return Object.prototype.toString.call(value);
  }
}

/** 只校验 to.sessionId 的形状；Key 范围判定要在会话存在之前用它。 */
export function sessionIdOfBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidEnvelope('request body must be a JSON object');
  }
  const to = body.to;
  if (!to || typeof to !== 'object' || Array.isArray(to)) {
    throw invalidEnvelope('to must be an object with sessionId, got ' + describe(to));
  }
  for (const field of Object.keys(to)) {
    if (field !== 'sessionId') {
      throw invalidEnvelope('to.' + field + ' is not supported; EA2A addresses sessions with to.sessionId');
    }
  }
  const sessionId = to.sessionId;
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw invalidEnvelope('to.sessionId must be 1-128 characters of [A-Za-z0-9._-] and not "." or "..", got '
      + describe(sessionId));
  }
  return sessionId;
}

function imagesOf(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalidEnvelope('images must be an array, got ' + describe(value));
  if (value.length > MAX_IMAGES) {
    throw invalidEnvelope('images must be at most ' + MAX_IMAGES + ' items, got ' + value.length);
  }
  const images = [];
  let total = 0;
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalidEnvelope('images[' + index + '] must be an object, got ' + describe(item));
    }
    const mime = item.mime;
    if (typeof mime !== 'string' || !/^image\/[A-Za-z0-9.+-]+$/.test(mime)) {
      throw invalidEnvelope('images[' + index + '].mime must be an image mime type, got ' + describe(mime));
    }
    const dataUrl = item.dataUrl;
    if (typeof dataUrl !== 'string') {
      throw invalidEnvelope('images[' + index + '].dataUrl must be a string, got ' + describe(dataUrl));
    }
    const hit = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!hit || !BASE64_RE.test(hit[2])) {
      throw invalidEnvelope('images[' + index + '].dataUrl must be data:<mime>;base64,<data>, got '
        + describe(dataUrl.slice(0, 40)));
    }
    if (hit[1] !== mime) {
      throw invalidEnvelope('images[' + index + '].mime must equal the dataUrl mime, got mime=' + describe(mime)
        + ' dataUrl=' + describe(hit[1]));
    }
    const name = item.name === undefined ? '' : item.name;
    if (typeof name !== 'string' || name.length > 200) {
      throw invalidEnvelope('images[' + index + '].name must be a string of at most 200 characters, got ' + describe(name));
    }
    const data = Buffer.from(hit[2], 'base64');
    if (data.length === 0) {
      throw invalidEnvelope('images[' + index + '] must decode to at least 1 byte, got 0 bytes');
    }
    if (data.length > MAX_IMAGE_BYTES) {
      throw invalidEnvelope('images[' + index + '] exceeds the ' + MAX_IMAGE_BYTES + '-byte limit: got '
        + data.length + ' bytes');
    }
    total += data.length;
    if (total > MAX_IMAGES_TOTAL_BYTES) {
      throw invalidEnvelope('images total exceeds the ' + MAX_IMAGES_TOTAL_BYTES + '-byte limit: got ' + total + ' bytes');
    }
    images.push({ name, mime, data });
  }
  return images;
}

function fromOf(value) {
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
    throw invalidEnvelope('from must be an object, got ' + describe(value));
  }
  const from = value || {};
  const instance = from.instance === undefined ? 'unknown' : from.instance;
  if (typeof instance !== 'string' || instance.length > 128) {
    throw invalidEnvelope('from.instance must be a string of at most 128 characters, got ' + describe(instance));
  }
  const agent = from.agent === undefined ? '' : from.agent;
  if (typeof agent !== 'string' || agent.length > 128) {
    throw invalidEnvelope('from.agent must be a string of at most 128 characters, got ' + describe(agent));
  }
  const name = from.name === undefined ? '' : from.name;
  if (typeof name !== 'string' || name.length > 200) {
    throw invalidEnvelope('from.name must be a string of at most 200 characters, got ' + describe(name));
  }
  const about = from.about === undefined ? '' : from.about;
  if (typeof about !== 'string' || about.length > MAX_ABOUT_CHARS) {
    throw invalidEnvelope('from.about must be a string of at most ' + MAX_ABOUT_CHARS + ' characters, got ' + describe(about));
  }
  for (const field of Object.keys(from)) {
    if (EA2A_FROM_FIELDS.indexOf(field) >= 0) continue;
    if (field === 'address') throw invalidEnvelope('from.address is not an EA2A v1 field');
    throw invalidEnvelope('unknown field: from.' + field);
  }
  const trimmedAgent = agent.trim();
  if (!trimmedAgent) {
    return {
      instance: instance.trim() || 'unknown',
      agent: 'unknown',
      name: UNKNOWN_AGENT_NAME,
      about,
    };
  }
  return {
    instance: instance.trim() || 'unknown',
    agent: trimmedAgent,
    name: name || trimmedAgent,
    about,
  };
}

/** 校验完整 EA2A v1 信封；字段集合与上限与 Connect remote-comm 一致。 */
function envelopeOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidEnvelope('request body must be a JSON object');
  }
  for (const field of Object.keys(body)) {
    if (EA2A_FIELDS.indexOf(field) < 0) throw invalidEnvelope('unknown field: ' + field);
  }
  if (body.version !== 1) throw invalidEnvelope('version must be 1, got ' + describe(body.version));
  if (typeof body.id !== 'string' || !EA2A_ID_RE.test(body.id)) {
    throw invalidEnvelope('id must be 1-200 characters of [A-Za-z0-9._:-], got ' + describe(body.id));
  }
  const sessionId = sessionIdOfBody(body);
  const text = body.text === undefined ? '' : body.text;
  if (typeof text !== 'string') throw invalidEnvelope('text must be a string, got ' + describe(text));
  if (text.length > MAX_TEXT_CHARS) {
    throw invalidEnvelope('text must be at most ' + MAX_TEXT_CHARS + ' characters, got ' + text.length);
  }
  const images = imagesOf(body.images);
  if (!text.trim() && !images.length) {
    throw invalidEnvelope('text must be a non-empty string when no images are given, got ' + describe(body.text));
  }
  const from = fromOf(body.from);
  if (body.replyTo !== undefined && (typeof body.replyTo !== 'string' || body.replyTo.length > 200)) {
    throw invalidEnvelope('replyTo must be a string of at most 200 characters, got ' + describe(body.replyTo));
  }
  if (body.t !== undefined && typeof body.t !== 'string') {
    throw invalidEnvelope('t must be a string, got ' + describe(body.t));
  }
  return {
    id: body.id,
    from,
    to: { sessionId },
    text,
    images,
    replyTo: body.replyTo || '',
    t: body.t || '',
  };
}

/** 注入正文的来源标注。 */
function sourceLabelOf(from) {
  const instance = from.instance || 'unknown';
  if (from.agent === 'unknown' && from.name === UNKNOWN_AGENT_NAME) {
    return instance + '/unknown (未知的外部 Agent)' + (from.about ? ': ' + from.about : '');
  }
  let label = instance + '/' + (from.agent || 'unknown');
  if (from.name && from.name !== from.agent) label += ' (' + from.name + ')';
  if (from.about) label += ': ' + from.about;
  return label;
}

function resolveErrorOf(failure, sessionId) {
  const code = failure && failure.code;
  const message = String((failure && failure.message) || failure || 'session resolution failed');
  if (code === 'session/not-found') return httpError(404, 'not_found', 'session not found: ' + sessionId);
  if (code === 'session/agent-busy' || code === 'session/writer-held') return httpError(409, 'conflict', message);
  if (code === 'gateway/internal') return httpError(500, 'internal_error', 'session resolution failed: ' + message);
  return httpError(503, 'session_unavailable', message);
}

/** 用 DSH 的普通会话解析与恢复策略找到目标会话的活 Agent；不创建新会话。 */
export async function resolveAgentForDelivery(ctx, sessionId) {
  const controller = ctx.get('sessionController');
  if (controller && typeof controller.resolveAgent === 'function') {
    let result;
    try {
      result = await controller.resolveAgent(sessionId);
    } catch (error) {
      throw resolveErrorOf(error, sessionId);
    }
    if (result && result.agent) return result.agent;
    throw resolveErrorOf(result && result.error, sessionId);
  }
  const agents = ctx.get('agents');
  const live = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
  if (live) {
    const origin = live.session && live.session.header ? live.session.header.origin : undefined;
    if (origin === 'subagent') {
      throw httpError(409, 'conflict', 'session ' + sessionId + ' is owned by subagent routing');
    }
    return live;
  }
  throw httpError(503, 'session_unavailable',
    'DSH sessionController is not available; cannot resolve or resume session ' + sessionId);
}

/** 把信封正文换成 DSH 的 user 消息内容块；图片需要 attachments 服务。 */
async function contentOf(ctx, envelope) {
  const content = [{
    type: 'text',
    text: '[外部 Agent ' + sourceLabelOf(envelope.from) + '] ' + envelope.text,
  }];
  if (envelope.images.length) {
    const attachments = ctx.get('attachments');
    if (!attachments || typeof attachments.saveImages !== 'function') {
      throw httpError(503, 'attachments_unavailable',
        'DSH attachments service is not available; cannot accept images');
    }
    let refs;
    try {
      refs = await attachments.saveImages(envelope.images.map((image) => ({
        data: image.data,
        mediaType: image.mime,
        name: image.name || undefined,
      })));
    } catch (error) {
      throw httpError(400, 'invalid_images',
        'images were rejected by DSH attachments: ' + String((error && error.message) || error));
    }
    for (const ref of refs || []) content.push({ type: 'image', attachment: ref });
  }
  return content;
}

/**
 * 该条 EA2A 消息的去重键：与 Connect remote-comm 的五段组成一致。
 * 免鉴权的请求第一段为 null，与任何字符串 Key id 都不同。
 */
function seenKeyOf(keyId, envelope) {
  return JSON.stringify([
    keyId === undefined ? null : keyId,
    envelope.from.instance,
    envelope.from.agent,
    envelope.to.sessionId,
    envelope.id,
  ]);
}

export function applyReceive(ctx, cfg) {
  const { store, release } = acquireKeyStore(cfg.keyFile, ctx.logger);
  const seen = new Map();
  const inflight = new Map();
  const logger = ctx.logger || {};
  const warn = (line) => { if (typeof logger.warn === 'function') logger.warn(line); };
  const info = (line) => { if (typeof logger.info === 'function') logger.info(line); };
  let authRequired = store.enabledCount() > 0;
  const noteAuthState = (required) => {
    if (required === authRequired) return;
    authRequired = required;
    if (required) info('connect receive EA2A authentication enabled: enabledKeys=' + store.enabledCount());
    else warn(UNAUTHENTICATED_WARNING);
  };

  const rememberSeen = (seenKey) => {
    seen.delete(seenKey);
    seen.set(seenKey, Date.now());
    while (seen.size > DEFAULT_SEEN_LIMIT) seen.delete(seen.keys().next().value);
  };
  const duplicateOf = (id) => ({ ok: true, accepted: false, duplicate: true, id });

  const deliver = async (agent, envelope, keyId) => {
    const content = await contentOf(ctx, envelope);
    try {
      await agent.followup({
        id: randomUUID(),
        role: 'user',
        content,
        source: { kind: 'user' },
      });
    } catch (error) {
      throw httpError(500, 'inject_failed', String((error && error.message) || error));
    }
    rememberSeen(seenKeyOf(keyId, envelope));
    info('connect receive injected: id=' + envelope.id + ' sessionId=' + envelope.to.sessionId
      + ' key=' + (keyId === null ? 'anonymous' : keyId) + ' from=' + sourceLabelOf(envelope.from));
  };

  const handleInbound = async (req, res) => {
    const requiresKey = store.enabledCount() > 0;
    noteAuthState(requiresKey);
    let key = null;
    if (requiresKey) {
      const offered = bearerOf(req);
      if (!offered) {
        sendJson(res, 401, { ok: false, code: 'unauthorized', error: 'unauthorized: missing or invalid EA2A key' });
        return;
      }
      const auth = store.authenticate(offered);
      if (!auth.ok) {
        if (auth.reason === 'disabled') {
          sendJson(res, 403, { ok: false, code: 'forbidden', error: 'forbidden: EA2A key is disabled' });
        } else {
          sendJson(res, 401, { ok: false, code: 'unauthorized', error: 'unauthorized: missing or invalid EA2A key' });
        }
        return;
      }
      key = auth.key;
      try {
        if (store.markUsed(key.id) === false) {
          warn('connect receive could not update lastUsedAt: key=' + key.id);
        }
      } catch (error) {
        warn('connect receive could not persist lastUsedAt: key=' + key.id + ' error='
          + String((error && error.message) || error));
      }
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      sendJson(res, 415, { ok: false, code: 'unsupported_media_type', error: 'content-type must be application/json' });
      return;
    }
    let raw;
    try {
      raw = await readBody(req, cfg.maxBodyBytes);
    } catch (error) {
      sendJson(res, error && error.status ? error.status : 400, {
        ok: false,
        code: (error && error.code) || 'request_failed',
        error: String((error && error.message) || error),
      });
      return;
    }
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'invalid_json', error: 'invalid JSON body' });
      return;
    }
    let sessionId;
    try {
      sessionId = sessionIdOfBody(body);
    } catch (error) {
      sendJson(res, 400, { ok: false, code: error.code || 'invalid_envelope', error: String(error.message) });
      return;
    }
    if (key && !store.allows(key, sessionId)) {
      sendJson(res, 403, { ok: false, code: 'forbidden', error: 'forbidden: EA2A key cannot reach session ' + sessionId });
      return;
    }
    let agent;
    try {
      agent = await resolveAgentForDelivery(ctx, sessionId);
    } catch (error) {
      sendJson(res, error.status || 503, {
        ok: false,
        code: error.code || 'session_unavailable',
        error: String((error && error.message) || error),
      });
      return;
    }
    let envelope;
    try {
      envelope = envelopeOf(body);
    } catch (error) {
      sendJson(res, 400, { ok: false, code: error.code || 'invalid_envelope', error: String(error.message) });
      return;
    }
    const headerId = String(req.headers['idempotency-key'] || '').trim();
    if (headerId && headerId !== envelope.id) {
      sendJson(res, 400, { ok: false, code: 'idempotency_mismatch', error: 'Idempotency-Key must equal envelope.id' });
      return;
    }
    const keyId = key ? key.id : null;
    const seenKey = seenKeyOf(keyId, envelope);
    for (;;) {
      if (seen.has(seenKey)) {
        sendJson(res, 200, duplicateOf(envelope.id));
        return;
      }
      const pending = inflight.get(seenKey);
      if (pending) {
        try { await pending; } catch (error) { /* 首投失败：本次请求重新投递 */ }
        if (seen.has(seenKey)) {
          sendJson(res, 200, duplicateOf(envelope.id));
          return;
        }
        continue;
      }
      const job = deliver(agent, envelope, keyId);
      inflight.set(seenKey, job);
      try {
        await job;
      } catch (error) {
        sendJson(res, error && error.status ? error.status : 500, {
          ok: false,
          code: (error && error.code) || 'inject_failed',
          error: String((error && error.message) || error),
        });
        return;
      } finally {
        if (inflight.get(seenKey) === job) inflight.delete(seenKey);
      }
      sendJson(res, 202, {
        ok: true,
        accepted: true,
        id: envelope.id,
        sessionId: envelope.to.sessionId,
      });
      return;
    }
  };

  const server = http.createServer((req, res) => {
    const pathname = String((req.url || '').split('?')[0]);
    if (pathname === '/api/health') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        sendJson(res, 405, {
          ok: false,
          code: 'method_not_allowed',
          error: 'method ' + String(req.method || '') + ' not allowed; expected GET',
        });
        return;
      }
      sendJson(res, 200, { ok: true, service: 'connect-receive', sessionId: null, routing: 'to.sessionId' });
      return;
    }
    if (pathname !== EA2A_RECEIVE_PATH) {
      sendJson(res, 404, { ok: false, code: 'not_found', error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      sendJson(res, 405, {
        ok: false,
        code: 'method_not_allowed',
        error: 'method ' + String(req.method || '') + ' not allowed; expected POST',
      });
      return;
    }
    handleInbound(req, res).catch((error) => {
      warn('connect receive request failed: ' + String((error && error.message) || error));
      if (res.headersSent) {
        try { res.end(); } catch (closeError) { /* 响应已关闭 */ }
        return;
      }
      const status = error && error.status ? error.status : 500;
      sendJson(res, status, {
        ok: false,
        code: (error && error.code) || 'request_failed',
        error: String((error && error.message) || error),
      });
    });
  });
  server.maxConnections = 128;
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
    warn('connect receive server failed: ' + String((error && error.message) || error));
  });
  server.listen(cfg.listenPort, cfg.listenHost, () => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : cfg.listenPort;
    const enabled = store.enabledCount();
    authRequired = enabled > 0;
    info('connect receive listening: host=' + cfg.listenHost + ' port=' + boundPort + ' keys=' + enabled);
    if (enabled === 0) warn(UNAUTHENTICATED_WARNING);
  });
}
