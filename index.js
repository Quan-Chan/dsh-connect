/**
 * Connect 互联（DSH 侧）：同一插件包提供使用、通信、接收三个入口。
 *
 * 入口由 cordis.patch.yml 的三行插入，config.mode 选择：
 *   use     connect_control / connect_sessions：Connect remote-control（默认 3399）
 *   comm    connect_comm：Connect EA2A 接收入口 POST /api/ea2a/message（默认 3400）
 *   receive DSH 自建接收入口：POST /api/ea2a/message，接收 Connect 的 EA2A 出站（默认 3421）
 *
 * 鉴权：远程控制 Key 从 config.keyEnv 读，通信 Key 从 config.commKeyEnv 读；令牌不写日志与错误。
 * 接收入口的 /api/ea2a/message 是 DSH 侧的路径，不是 Connect 的接口。Connect 对目标表
 * 的 baseUrl 原样 POST，不追加路径，所以目标表里要写完整 URL。
 * 依赖：@deepseek-ai/dsh-tools 由 DSH 运行时提供，列在 peerDependencies。
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'connect';
export const inject = ['tools'];

const DEFAULT_BASE_URL = 'http://127.0.0.1:3399';
const DEFAULT_COMM_BASE_URL = 'http://127.0.0.1:3400';
const DEFAULT_KEY_ENV = 'CONNECT_REMOTE_KEY';
const DEFAULT_COMM_KEY_ENV = 'CONNECT_COMM_KEY';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_ERROR_CHARS = 300;
const DEFAULT_RECEIVE_HOST = '127.0.0.1';
const DEFAULT_RECEIVE_PORT = 3421;
const DEFAULT_RECEIVE_BODY_BYTES = 1048576;
const DEFAULT_SEEN_LIMIT = 1000;
const MODES = ['use', 'comm', 'receive'];
const EA2A_RECEIVE_PATH = '/api/ea2a/message';
const EA2A_FIELDS = ['version', 'id', 'from', 'to', 'text', 'images', 'replyTo', 't'];
const EA2A_FROM_FIELDS = ['instance', 'agent', 'name', 'about'];
const EA2A_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const MAX_TEXT_CHARS = 64 * 1024;

/** 配置收窄：缺项用默认值，给了但形状不对的值原样报出来。 */
function configOf(config) {
  const value = (config && typeof config === 'object') ? config : {};
  const mode = String(value.mode === undefined ? 'use' : value.mode).trim();
  if (MODES.indexOf(mode) < 0) {
    throw new Error('connect config.mode must be one of ' + MODES.join(', ') + ', got ' + JSON.stringify(value.mode));
  }
  const urlOf = (raw, fallback, field) => {
    const url = String(raw === undefined ? fallback : raw).trim();
    if (!/^https?:\/\//.test(url)) {
      throw new Error('connect config.' + field + ' must be an http(s) URL, got ' + JSON.stringify(raw));
    }
    return url.replace(/\/+$/, '');
  };
  const keyEnvOf = (raw, fallback, field) => {
    const keyEnv = String(raw === undefined ? fallback : raw).trim();
    if (!keyEnv) {
      throw new Error('connect config.' + field + ' must be a non-empty string, got ' + JSON.stringify(raw));
    }
    return keyEnv;
  };
  const timeout = Number(value.timeoutMs);
  const port = Number(value.listenPort);
  const bodyBytes = Number(value.maxBodyBytes);
  const cfg = {
    mode,
    baseUrl: urlOf(value.baseUrl, DEFAULT_BASE_URL, 'baseUrl'),
    keyEnv: keyEnvOf(value.keyEnv, DEFAULT_KEY_ENV, 'keyEnv'),
    commBaseUrl: urlOf(value.commBaseUrl === undefined ? (value.baseUrl === undefined ? DEFAULT_COMM_BASE_URL : value.baseUrl) : value.commBaseUrl, DEFAULT_COMM_BASE_URL, 'commBaseUrl'),
    commKeyEnv: keyEnvOf(value.commKeyEnv, DEFAULT_COMM_KEY_ENV, 'commKeyEnv'),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    // 自我标识：协议里未被软件补全的部分（实例名、Agent 标识与名称）；接收端按它标注来源
    instanceName: value.instanceName === undefined ? 'dsh' : String(value.instanceName).trim() || 'dsh',
    agentId: value.agentId === undefined ? '' : String(value.agentId).trim(),
    agentName: value.agentName === undefined ? '' : String(value.agentName).trim(),
  };
  if (mode === 'receive') {
    cfg.listenHost = String(value.listenHost === undefined ? DEFAULT_RECEIVE_HOST : value.listenHost).trim();
    if (!cfg.listenHost) throw new Error('connect config.listenHost must be a non-empty string, got ' + JSON.stringify(value.listenHost));
    cfg.listenPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_RECEIVE_PORT;
    cfg.sessionId = String(value.sessionId === undefined ? 'dsh-connect-inbox' : value.sessionId).trim();
    if (!cfg.sessionId) throw new Error('connect config.sessionId must be a non-empty string, got ' + JSON.stringify(value.sessionId));
    cfg.maxBodyBytes = Number.isInteger(bodyBytes) && bodyBytes > 0 ? bodyBytes : DEFAULT_RECEIVE_BODY_BYTES;
    cfg.seenLimit = DEFAULT_SEEN_LIMIT;
    cfg.cwd = value.cwd === undefined ? '' : String(value.cwd).trim();
    cfg.provider = value.provider === undefined ? '' : String(value.provider).trim();
    cfg.model = value.model === undefined ? '' : String(value.model).trim();
  }
  return cfg;
}

/** 令牌只在请求头里出现；错误文本不带它。 */
function tokenOf(envName) {
  const token = process.env[envName];
  if (!token) {
    throw new Error('Connect key is not set: environment variable ' + envName + ' is empty');
  }
  return token;
}

/** 一次请求：连接失败、超时、非 2xx 都变成可读的错误，正文最多留一小段。 */
async function request(url, cfg, method, path, body, signal, envName, extraHeaders) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const relay = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', relay, { once: true });
  }
  try {
    const headers = Object.assign({ authorization: 'Bearer ' + tokenOf(envName) }, extraHeaders || {});
    const init = { method, headers, signal: controller.signal };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url + path, init);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (error) {
      data = null;
    }
    if (!res.ok) {
      const reason = data && data.error ? String(data.error) : String(text || '').slice(0, MAX_ERROR_CHARS);
      throw new Error('Connect HTTP ' + res.status + ' on ' + method + ' ' + path + ': ' + reason);
    }
    return { status: res.status, data };
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('Connect request timed out after ' + cfg.timeoutMs + 'ms: ' + method + ' ' + path);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}

/** 工具参数里的 args：对象原样用，字符串按 JSON 解析，缺省为空对象。 */
function argsOf(value) {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new Error('args must be a JSON object, got ' + JSON.stringify(value));
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    throw new Error('args must be a JSON object, got ' + JSON.stringify(value));
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('args must be an object, got ' + JSON.stringify(value));
  }
  return value;
}

/** 工具输出的公共形状：结果按 JSON 原样显示。 */
function outputOf() {
  return {
    schema: { type: 'json' },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

/** 信封标识：时间戳加随机段，接收端用它去重。 */
function envelopeIdOf() {
  return 'msg-' + Date.now().toString(36) + '-' + randomBytes(8).toString('hex');
}

/** 使用入口：远程控制 Key 授权，会话列表与会话控制两个工具。 */
function applyUse(ctx, cfg) {
  ctx.tools.register(defineTool({
    name: 'connect_control',
    description: 'Run one session operation on a Connect instance through its remote control interface. action=message sends text to a session (POST /api/sessions/:id/messages); action=command runs a session command (POST /api/sessions/:id/commands); action=stop stops the current reply (POST /api/sessions/:id/stop). sessionId is a Connect session id from connect_sessions. message needs text; command needs command and accepts an optional args object; stop takes no extra fields. Requires a remote control key with the conversation permission.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'Session operation: message, command or stop',
      },
      sessionId: {
        type: 'string',
        required: true,
        description: 'Target Connect session id, from connect_sessions',
      },
      text: {
        type: 'string',
        description: 'Message text, required for action=message',
      },
      command: {
        type: 'string',
        description: 'Session command id from the Connect command list, required for action=command',
      },
      args: {
        type: 'json',
        description: 'Optional argument object for action=command',
      },
    },
    output: outputOf(),
    async execute(args, exec) {
      const action = args.action === undefined ? '' : String(args.action).trim();
      const sessionId = args.sessionId === undefined ? '' : String(args.sessionId).trim();
      if (!sessionId) throw new Error('connect_control needs a non-empty sessionId');
      const path = '/api/sessions/' + encodeURIComponent(sessionId);
      const signal = exec && exec.signal;
      if (action === 'message') {
        const text = args.text === undefined ? '' : String(args.text);
        if (!text.trim()) throw new Error('connect_control action=message needs non-empty text');
        const res = await request(cfg.baseUrl, cfg, 'POST', path + '/messages', { text }, signal, cfg.keyEnv);
        return res.data;
      }
      if (action === 'command') {
        const command = args.command === undefined ? '' : String(args.command).trim();
        if (!command) throw new Error('connect_control action=command needs a non-empty command');
        const body = { command };
        if (args.args !== undefined && args.args !== null) body.args = argsOf(args.args);
        const res = await request(cfg.baseUrl, cfg, 'POST', path + '/commands', body, signal, cfg.keyEnv);
        return res.data;
      }
      if (action === 'stop') {
        const res = await request(cfg.baseUrl, cfg, 'POST', path + '/stop', {}, signal, cfg.keyEnv);
        return res.data;
      }
      throw new Error('connect_control action must be message, command or stop, got ' + JSON.stringify(args.action));
    },
    presentCall(args) {
      return {
        card: 'generic',
        kind: 'write',
        title: 'Connect: ' + String(args.action || 'session') + ' ' + String(args.sessionId || ''),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'connect_sessions',
    description: 'List the sessions of a Connect instance through its remote control interface: sessionId, title, workspace, mode, permission, busy. Use it before addressing a session by id. Requires a remote control key with the conversation permission.',
    parameters: {},
    output: outputOf(),
    execute(_args, exec) {
      return request(cfg.baseUrl, cfg, 'GET', '/api/sessions', undefined, exec && exec.signal, cfg.keyEnv).then((res) => res.data);
    },
    presentCall() {
      return { card: 'generic', kind: 'read', title: 'List Connect sessions' };
    },
  }));
}

/** 通信入口：EA2A Key 授权，按 Connect remote-comm 的 EA2A v1 信封投递到指定会话。 */
function applyComm(ctx, cfg) {
  ctx.tools.register(defineTool({
    name: 'connect_comm',
    description: 'Send one Agent message from this DSH instance to a session of a Connect instance through the Connect EA2A interface (POST /api/ea2a/message, envelope version 1). sessionId names the receiving Connect session; text and images are the content (at least one is required); about is your own optional self description; replyTo is an optional earlier message id. The request carries Authorization: Bearer <communication key> and Idempotency-Key equal to the generated envelope id; the source is this DSH instance.',
    parameters: {
      sessionId: {
        type: 'string',
        required: true,
        description: 'Receiving session id on the Connect instance',
      },
      text: {
        type: 'string',
        description: 'Message text; required when no images are given',
      },
      images: {
        type: 'json',
        description: 'Optional image list, each {name, mime, dataUrl}',
      },
      about: {
        type: 'string',
        description: 'Optional one-line self description shown to the receiver as from.about',
      },
      replyTo: {
        type: 'string',
        description: 'Optional id of an earlier message this replies to',
      },
    },
    output: outputOf(),
    execute(args, exec) {
      const id = envelopeIdOf();
      const sessionId = args.sessionId === undefined ? '' : String(args.sessionId).trim();
      if (!sessionId) throw new Error('connect_comm needs a non-empty sessionId');
      const text = args.text === undefined ? '' : String(args.text);
      let images;
      if (args.images !== undefined && args.images !== null) {
        if (!Array.isArray(args.images)) {
          throw new Error('connect_comm images must be an array, got ' + JSON.stringify(args.images));
        }
        images = args.images;
      }
      if (!text.trim() && !(images && images.length)) {
        throw new Error('connect_comm needs text or images');
      }
      const from = { instance: cfg.instanceName };
      if (cfg.agentId) from.agent = cfg.agentId;
      if (cfg.agentName) from.name = cfg.agentName;
      const about = args.about === undefined ? '' : String(args.about).trim();
      if (about) from.about = about;
      const body = {
        version: 1,
        id,
        from,
        to: { sessionId },
        text,
        t: new Date().toISOString(),
      };
      if (images) body.images = images;
      const replyTo = args.replyTo === undefined ? '' : String(args.replyTo).trim();
      if (replyTo) body.replyTo = replyTo;
      return request(cfg.commBaseUrl, cfg, 'POST', EA2A_RECEIVE_PATH, body, exec && exec.signal, cfg.commKeyEnv, {
        'idempotency-key': id,
      }).then((res) => Object.assign({ ok: true, id }, res.data || {}, { status: res.status }));
    },
    presentCall(args) {
      return { card: 'generic', kind: 'write', title: 'Message Connect session ' + String(args.sessionId || '') };
    },
  }));
}

/** 常量时间比较，长度不同直接不相等。 */
function sameToken(expected, actual) {
  const left = Buffer.from(String(expected || ''));
  const right = Buffer.from(String(actual || ''));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** EA2A 的 JSON 媒体类型：application/json，可带 charset=utf-8。 */
function isJsonContentType(value) {
  const raw = String(value || '').trim().toLowerCase();
  const parts = raw.split(';');
  if (parts[0].trim() !== 'application/json') return false;
  for (const part of parts.slice(1)) {
    const text = part.trim();
    if (!text) continue;
    const at = text.indexOf('=');
    if (at < 0) return false;
    if (text.slice(0, at).trim() !== 'charset') return false;
    let charset = text.slice(at + 1).trim();
    if (charset.length >= 2 && charset.startsWith('"') && charset.endsWith('"')) {
      charset = charset.slice(1, -1).trim();
    }
    if (charset !== 'utf-8' && charset !== 'utf8') return false;
  }
  return true;
}

/** 接收入口的 EA2A v1 信封校验：to.sessionId 必须等于配置的 DSH 会话。 */
function receiveEnvelopeOf(body, sessionId) {
  const fail = (message) => {
    throw Object.assign(new Error(message), { status: 400, code: 'invalid_envelope' });
  };
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('request body must be a JSON object');
  for (const field of Object.keys(body)) {
    if (EA2A_FIELDS.indexOf(field) < 0) fail('unknown field: ' + field);
  }
  if (body.version !== 1) fail('version must be 1, got ' + JSON.stringify(body.version));
  if (typeof body.id !== 'string' || !EA2A_ID_RE.test(body.id)) {
    fail('id must be 1-200 characters of [A-Za-z0-9._:-], got ' + JSON.stringify(body.id));
  }
  const to = body.to;
  if (!to || typeof to !== 'object' || Array.isArray(to)) fail('to must be an object with sessionId');
  for (const field of Object.keys(to)) {
    if (field !== 'sessionId') fail('to.' + field + ' is not supported; EA2A addresses sessions with to.sessionId');
  }
  if (to.sessionId !== sessionId) {
    fail('to.sessionId must equal the receive sessionId ' + JSON.stringify(sessionId)
      + ', got ' + JSON.stringify(to.sessionId));
  }
  const text = body.text === undefined ? '' : body.text;
  if (typeof text !== 'string') fail('text must be a string, got ' + JSON.stringify(text));
  if (!text.trim()) fail('text must be a non-empty string');
  if (text.length > MAX_TEXT_CHARS) fail('text must be at most ' + MAX_TEXT_CHARS + ' characters, got ' + text.length);
  if (body.replyTo !== undefined && (typeof body.replyTo !== 'string' || body.replyTo.length > 200)) {
    fail('replyTo must be a string of at most 200 characters');
  }
  if (body.t !== undefined && typeof body.t !== 'string') fail('t must be a string');
  if (body.images !== undefined && !Array.isArray(body.images)) fail('images must be an array');
  const from = body.from === undefined || body.from === null ? {} : body.from;
  if (typeof from !== 'object' || Array.isArray(from)) fail('from must be an object');
  for (const field of Object.keys(from)) {
    if (EA2A_FROM_FIELDS.indexOf(field) < 0) {
      fail(field === 'address' ? 'from.address is not an EA2A v1 field' : 'unknown field: from.' + field);
    }
  }
  const instance = from.instance === undefined ? 'unknown' : from.instance;
  if (typeof instance !== 'string' || instance.length > 128) fail('from.instance must be a string of at most 128 characters');
  const agent = from.agent === undefined ? '' : from.agent;
  if (typeof agent !== 'string' || agent.length > 128) fail('from.agent must be a string of at most 128 characters');
  const name = from.name === undefined ? '' : from.name;
  if (typeof name !== 'string' || name.length > 200) fail('from.name must be a string of at most 200 characters');
  const about = from.about === undefined ? '' : from.about;
  if (typeof about !== 'string' || about.length > 300) fail('from.about must be a string of at most 300 characters');
  return {
    id: body.id,
    text,
    from: { instance: instance.trim() || 'unknown', agent: agent.trim(), name: name.trim(), about: about.trim() },
  };
}

/** 注入正文里的来源标注；缺 agent 时按 EA2A 的未知外部 Agent 标注。 */
function sourceLabelOf(from) {
  const instance = from.instance || 'unknown';
  const agent = from.agent || '';
  if (!agent) return instance + '/unknown (未知的外部 Agent)' + (from.about ? ': ' + from.about : '');
  let label = instance + '/' + agent;
  if (from.name && from.name !== agent) label += ' (' + from.name + ')';
  if (from.about) label += ': ' + from.about;
  return label;
}

/** 接收入口：回环 HTTP 端口，校验 EA2A 信封与幂等，把消息注入配置的 DSH 会话。 */
function applyReceive(ctx, cfg) {
  const seen = new Map();
  const inflight = new Map();
  let handle = null;
  let creating = null;

  /** 取目标 Agent：已有活 Agent 直接用；没有就按 DSH 默认模型新建一个。 */
  const ensureAgent = async () => {
    const agents = ctx.get('agents');
    if (!agents) throw new Error('DSH agents service is not available');
    const live = agents.get(cfg.sessionId);
    if (live) return live;
    if (creating) return creating;
    const selection = (ctx.get('agentDefaultModel') && typeof ctx.get('agentDefaultModel').currentSelection === 'function')
      ? ctx.get('agentDefaultModel').currentSelection() : null;
    const provider = cfg.provider || (selection && selection.provider);
    const model = cfg.model || (selection && selection.model);
    if (!provider || !model) throw new Error('no model selection for receive session; configure agentDefaultModel or receive.provider/model');
    const options = { provider, model };
    if (selection && selection.reasoningEffort && !cfg.provider) options.reasoningEffort = selection.reasoningEffort;
    // 持久会话已存在时 create 会报 already exists：先按持久会话恢复，恢复不到再新建。
    const resume = async () => {
      if (typeof agents.resume !== 'function' || ctx.get('sessionQuery') === undefined) return null;
      const resumed = await agents.resume({ resumeSessionId: cfg.sessionId, agentOptions: options });
      handle = resumed;
      return resumed.agent;
    };
    creating = (async () => {
      try {
        const resumed = await resume();
        if (resumed) return resumed;
      } catch (error) {
        if (!/SESSION_QUERY_SESSION_NOT_FOUND|session .*not found/i.test(String((error && error.message) || error))) throw error;
      }
      try {
        const created = await agents.create({
          sessionId: cfg.sessionId,
          meta: { cwd: cfg.cwd || process.cwd() },
          agentOptions: options,
        });
        handle = created;
        return created.agent;
      } catch (error) {
        if (!/already exists/i.test(String((error && error.message) || error))) throw error;
        const resumed = await resume();
        if (!resumed) throw error;
        return resumed;
      }
    })().finally(() => { creating = null; });
    return creating;
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > cfg.maxBodyBytes) {
        reject(Object.assign(new Error('request body exceeds ' + cfg.maxBodyBytes + ' bytes'),
          { status: 413, code: 'payload_too_large' }));
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  const send = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(text);
  };

  const rememberSeen = (id) => {
    seen.delete(id);
    seen.set(id, Date.now());
    while (seen.size > cfg.seenLimit) seen.delete(seen.keys().next().value);
  };

  const inject = async (envelope) => {
    let agent;
    try {
      agent = await ensureAgent();
    } catch (error) {
      throw Object.assign(new Error(String((error && error.message) || error)),
        { status: 503, code: 'session_unavailable' });
    }
    const source = sourceLabelOf(envelope.from);
    const content = '[外部 Agent ' + source + '] ' + envelope.text;
    try {
      // DSH 的会话注入入口：带标识的用户角色消息进入会话信箱并唤醒一轮
      await agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: content }],
        source: { kind: 'user' },
      });
    } catch (error) {
      throw Object.assign(new Error(String((error && error.message) || error)),
        { status: 500, code: 'inject_failed' });
    }
    rememberSeen(envelope.id);
    ctx.logger.info('connect receive injected: id=' + envelope.id + ' sessionId=' + cfg.sessionId + ' from=' + source);
  };

  const duplicateOf = (id) => ({ ok: true, accepted: false, duplicate: true, id });

  const handleInbound = async (req, res) => {
    let token;
    try {
      token = tokenOf(cfg.commKeyEnv);
    } catch (error) {
      send(res, 503, { ok: false, code: 'key_missing', error: String(error.message || error) });
      return;
    }
    const bearer = /^Bearer (\S+)$/.exec(String(req.headers.authorization || '').trim());
    const offered = bearer ? bearer[1] : '';
    if (!sameToken(token, offered)) {
      send(res, 401, { ok: false, code: 'unauthorized', error: 'unauthorized: missing or invalid communication key' });
      return;
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      send(res, 415, { ok: false, code: 'unsupported_media_type', error: 'content-type must be application/json' });
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      send(res, error && error.status ? error.status : 400, {
        ok: false,
        code: (error && error.code) || 'request_failed',
        error: String((error && error.message) || error),
      });
      return;
    }
    let envelope;
    try {
      envelope = JSON.parse(body || '{}');
    } catch (error) {
      send(res, 400, { ok: false, code: 'invalid_json', error: 'invalid JSON body' });
      return;
    }
    try {
      envelope = receiveEnvelopeOf(envelope, cfg.sessionId);
    } catch (error) {
      send(res, error.status || 400, {
        ok: false, code: error.code || 'invalid_envelope', error: String((error && error.message) || error),
      });
      return;
    }
    const headerId = String(req.headers['idempotency-key'] || '').trim();
    if (headerId && headerId !== envelope.id) {
      send(res, 400, { ok: false, code: 'idempotency_mismatch', error: 'Idempotency-Key must equal envelope.id' });
      return;
    }
    for (;;) {
      if (seen.has(envelope.id)) { send(res, 200, duplicateOf(envelope.id)); return; }
      const pending = inflight.get(envelope.id);
      if (pending) {
        try { await pending; } catch (error) { /* 首投失败：本次请求继续重新投递 */ }
        if (seen.has(envelope.id)) { send(res, 200, duplicateOf(envelope.id)); return; }
        continue;
      }
      const job = inject(envelope);
      inflight.set(envelope.id, job);
      try {
        await job;
      } catch (error) {
        send(res, error.status || 500, {
          ok: false, code: error.code || 'inject_failed', error: String((error && error.message) || error),
        });
        return;
      } finally {
        if (inflight.get(envelope.id) === job) inflight.delete(envelope.id);
      }
      send(res, 202, { ok: true, accepted: true, id: envelope.id, sessionId: cfg.sessionId });
      return;
    }
  };

  const server = http.createServer((req, res) => {
    const pathname = String((req.url || '').split('?')[0]);
    if (req.method === 'GET' && pathname === '/api/health') {
      send(res, 200, { ok: true, service: 'connect-receive', sessionId: cfg.sessionId });
      return;
    }
    if (pathname !== EA2A_RECEIVE_PATH) {
      send(res, 404, { ok: false, code: 'not_found', error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      send(res, 405, {
        ok: false,
        code: 'method_not_allowed',
        error: 'method ' + String(req.method || '') + ' not allowed; expected POST',
      });
      return;
    }
    handleInbound(req, res).catch((error) => {
      const status = error && error.status ? error.status : 500;
      send(res, status, {
        ok: false,
        code: (error && error.code) || 'request_failed',
        error: String((error && error.message) || error),
      });
    });
  });
  server.maxConnections = 128;
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  ctx.effect(() => () => {
    try { server.close(); } catch (error) { /* 没起来 */ }
    if (handle) handle.dispose().catch(() => {});
  });
  server.listen(cfg.listenPort, cfg.listenHost, () => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : cfg.listenPort;
    ctx.logger.info('connect receive listening: host=' + cfg.listenHost + ' port=' + boundPort + ' sessionId=' + cfg.sessionId);
  });
  server.on('error', (error) => {
    ctx.logger.warn('connect receive server failed: ' + String((error && error.message) || error));
  });
}

export function apply(ctx, config) {
  const cfg = configOf(config);
  if (cfg.mode === 'comm') { applyComm(ctx, cfg); return; }
  if (cfg.mode === 'receive') { applyReceive(ctx, cfg); return; }
  applyUse(ctx, cfg);
}
