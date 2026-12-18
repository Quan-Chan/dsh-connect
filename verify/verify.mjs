/**
 * dsh-connect 的最小验证：本地假 HTTP 服务、假 DSH 上下文，不启动真实 DSH 或 Connect。
 * 运行：node verify/verify.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { registerHooks } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: new URL('./dsh-tools-stub.mjs', import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const plugin = await import('../index.js');

const REMOTE_TOKEN = 'rc_verify_remote_token';
const LIMITED_REMOTE_TOKEN = 'rc_verify_limited_remote_token';
const ADMIN_TOKEN = 'adm_verify_admin_token';
const COMM_SECRET = 'ck_verify_comm_secret_DO_NOT_LEAK_0123456789';
const LIMITED_META = {
  module: 'verify',
  name: 'front',
  port: 0,
  host: '127.0.0.1',
  authEnabled: true,
  coreLoop: true,
  commReady: true,
  eventCount: 0,
  version: '0.1.0',
};
const FAKE_META = {
  module: 'verify',
  conversations: [
    { id: 'conv-1', title: 'Verify', workspaceId: 'ws-1', mode: 'agent', permissionPreset: 'ask', pending: false, messages: 3, extra: 'ignored' },
    { id: 'conv-2', title: 'Busy', workspaceId: 'ws-2', mode: 'chat', permissionPreset: 'full', pending: true, messages: 1 },
    { id: 'conv-3', title: 'No workspace', workspaceId: 'missing', mode: '', permissionPreset: '', pending: false },
    null,
    { title: 'missing id' },
  ],
  workspaces: [
    { id: 'ws-1', path: 'D:/verify/one' },
    { id: 'ws-2', path: 'D:/verify/two' },
    null,
  ],
  sessionCommands: [{ id: 'compact', args: [] }, { id: 'interrupt', args: [] }],
};
const FAKE_ACTIONS = {
  ok: true,
  actions: [
    { action: 'send-message', permission: 'conversation' },
    { action: 'session-command-run', permission: 'conversation' },
    { action: 'interrupt', permission: 'conversation' },
    { action: 'workspace-rename', permission: 'conversation' },
    { action: 'session-attributes', permission: 'conversation' },
    { action: 'workspaces', permission: 'conversation' },
  ],
};
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-connect-verify-'));
const KEY_FILE = path.join(tmpDir, 'ea2a-keys.json');
process.env.VERIFY_REMOTE_KEY = REMOTE_TOKEN;
process.env.VERIFY_ADMIN_KEY = ADMIN_TOKEN;

let passed = 0;
function pass(name) {
  passed += 1;
  process.stdout.write('ok ' + passed + ' - ' + name + '\n');
}

function reply(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function startServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      Promise.resolve(handler(req, res, rawBody)).catch((error) => {
        reply(res, 500, { ok: false, error: String((error && error.message) || error) });
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, url: 'http://127.0.0.1:' + port });
    });
  });
}

function fakeCtx() {
  const toolMap = new Map();
  const effects = [];
  const logs = [];
  const skills = [];
  const services = new Map();
  return {
    toolMap,
    effects,
    logs,
    skillList: skills,
    services,
    tools: {
      register(tool) {
        if (typeof tool.name !== 'string' || !tool.name) throw new Error('tool name is required');
        toolMap.set(tool.name, tool);
      },
    },
    skills: {
      register(skill) {
        skills.push(skill);
        return () => {};
      },
    },
    effect(fn) {
      effects.push(fn());
    },
    logger: {
      info(line) { logs.push(String(line)); },
      warn(line) { logs.push('WARN ' + String(line)); },
    },
    get(name) { return services.get(name); },
  };
}

async function disposeCtx(ctx) {
  while (ctx.effects.length) {
    const dispose = ctx.effects.pop();
    if (typeof dispose !== 'function') continue;
    try {
      await dispose();
    } catch (error) {
      process.stderr.write('dispose failed: ' + String((error && error.message) || error) + '\n');
    }
  }
}

async function waitFor(predicate, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const got = predicate();
    if (got) return got;
    if (Date.now() > until) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function within(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out after ' + timeoutMs + 'ms')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (error) { /* 非 JSON 响应由断言报出 */ }
  return { status: res.status, headers: res.headers, body, text };
}

const connectRequests = [];
const connect = await startServer((req, res, rawBody) => {
  connectRequests.push({ method: req.method, url: req.url, headers: req.headers, rawBody });
  let body = null;
  if (rawBody) {
    try { body = JSON.parse(rawBody); } catch (error) { body = null; }
  }
  if (req.method === 'GET' && req.url === '/api/meta') {
    if (req.headers.authorization === 'Bearer ' + LIMITED_REMOTE_TOKEN) {
      reply(res, 200, LIMITED_META);
      return;
    }
    reply(res, 200, FAKE_META);
    return;
  }
  if (req.method === 'POST' && req.url === '/api/action') {
    if (body && body.action === 'rejected-action') {
      reply(res, 200, { ok: false, code: 'rejected', error: 'rejected by fake Connect' });
      return;
    }
    reply(res, 200, { ok: true, action: body && body.action, received: body });
    return;
  }
  if (req.method === 'GET' && req.url === '/api/actions') {
    reply(res, 200, FAKE_ACTIONS);
    return;
  }
  if (req.method === 'POST' && req.url === '/api/ea2a/message') {
    if (body && body.text === 'duplicate check') {
      reply(res, 200, { ok: true, accepted: false, duplicate: true, id: body.id });
      return;
    }
    if (body && body.text === 'unauthorized check') {
      reply(res, 401, { ok: false, code: 'unauthorized', error: 'unauthorized: missing or invalid EA2A key' });
      return;
    }
    if (body && body.text === 'echo unauthorized check') {
      reply(res, 401, {
        ok: false,
        code: 'unauthorized',
        error: 'unauthorized: ' + String(req.headers.authorization || ''),
      });
      return;
    }
    reply(res, 202, {
      ok: true,
      accepted: true,
      id: body && body.id,
      sessionId: body && body.to && body.to.sessionId,
    });
    return;
  }
  reply(res, 404, { ok: false, code: 'not_found', error: 'fake Connect: no route' });
});

let allToken = '';

// 假 DSH 会话与 Agent。
const followups = new Map();
const targetIds = ['dsh-verify-target', 'dsh-verify-other', 'dsh-verify-cold', 'dsh-verify-slow', 'dsh-sender-1'];
const agentsById = new Map();
for (const id of targetIds) {
  const agent = {
    id,
    session: { id, header: { id } },
    followup(message) {
      const list = followups.get(id) || [];
      list.push(message);
      followups.set(id, list);
    },
  };
  agentsById.set(id, agent);
  followups.set(id, []);
}
const agentOf = (id) => agentsById.get(id);
const followupCount = (id) => (followups.get(id) || []).length;
const liveAgents = new Map([
  ['dsh-verify-target', agentOf('dsh-verify-target')],
  ['dsh-verify-other', agentOf('dsh-verify-other')],
  ['dsh-verify-slow', agentOf('dsh-verify-slow')],
  ['dsh-sender-1', agentOf('dsh-sender-1')],
]);
const knownSessions = new Set(targetIds);
const resolveCalls = [];
const titles = new Map([['dsh-sender-1', '发件会话'], ['dsh-verify-target', '目标会话']]);
const sessionQuery = {
  async readTitle(id) {
    const title = titles.get(id);
    return title ? { title } : undefined;
  },
};
const savedImages = [];
const attachments = {
  async saveImages(inputs) {
    return inputs.map((input) => {
      savedImages.push(input);
      return {
        attachmentId: 'att-' + savedImages.length,
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 1,
        height: 1,
        ...(input.name ? { name: input.name } : {}),
      };
    });
  },
};
const sessionController = {
  async resolveAgent(sessionId) {
    resolveCalls.push(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (liveAgents.has(sessionId)) return { agent: liveAgents.get(sessionId) };
    if (knownSessions.has(sessionId)) {
      const agent = agentOf(sessionId);
      liveAgents.set(sessionId, agent);
      return { agent };
    }
    return { error: { code: 'session/not-found', message: 'session "' + sessionId + '" not found' } };
  },
};

const contexts = [];
let receiveCtx;
let recvBase = '';
let recvUrl = '';
let envelopeSeq = 0;

function newEnvelopeId() {
  envelopeSeq += 1;
  return 'msg-verify-' + String(envelopeSeq).padStart(4, '0');
}

function envelopeFor(sessionId, text, extra = {}) {
  const base = {
    version: 1,
    id: newEnvelopeId(),
    from: { instance: 'connect-local', agent: 'conv-local-1', name: 'Local Agent', about: 'sends verification' },
    to: { sessionId },
    text,
    replyTo: 'msg-verify-0000',
    t: '2026-12-17T00:00:01.000Z',
  };
  return Object.assign(base, extra);
}

function postEnvelopeAt(url, envelope, options = {}) {
  const headers = {
    'content-type': 'application/json',
    ...(options.noIdempotency ? {} : { 'idempotency-key': envelope.id }),
    ...(options.headers || {}),
  };
  if (!options.noAuth) {
    const token = options.token === undefined ? allToken : options.token;
    if (token !== undefined && token !== null) headers.authorization = 'Bearer ' + token;
  }
  return readJson(url, {
    method: options.method || 'POST',
    headers,
    body: options.rawBody !== undefined ? options.rawBody : JSON.stringify(envelope),
  });
}

function postEnvelope(envelope, options = {}) {
  return postEnvelopeAt(recvUrl, envelope, options);
}

try {
  assert.equal(plugin.name, 'connect');
  assert.deepEqual(plugin.inject, ['tools', 'skills']);

  // 使用入口：原有远程控制行为。
  const useCtx = fakeCtx();
  contexts.push(useCtx);
  plugin.apply(useCtx, { mode: 'use', keyEnv: 'VERIFY_REMOTE_KEY' });
  assert.deepEqual([...useCtx.toolMap.keys()].sort(), [
    'connect_action',
    'connect_actions',
    'connect_control',
    'connect_meta',
    'connect_sessions',
  ]);
  assert.equal(useCtx.skillList.length, 1);
  const remoteSkill = useCtx.skillList[0];
  assert.equal(remoteSkill.name, 'connect-remote-control');
  assert.equal(remoteSkill.source, 'bundled');
  assert.match(remoteSkill.content, /connect_sessions\(\{ baseUrl \}\)/);
  assert.match(remoteSkill.content, /connect_control\(\{ baseUrl, action, sessionId/);
  assert.match(remoteSkill.content, /connect_action\(\{ baseUrl, action, fields\? \}\)/);
  assert.match(remoteSkill.content, /connect_actions\(\{ baseUrl \}\)/);
  assert.match(remoteSkill.content, /connect_meta\(\{ baseUrl \}\)/);
  assert.match(remoteSkill.content, /\/api\/meta/);
  assert.match(remoteSkill.content, /\/api\/action/);
  assert.match(remoteSkill.content, /\/api\/actions/);
  assert.match(remoteSkill.content, /每次调用都必须传 baseUrl/);
  assert.equal(remoteSkill.content.includes('/api/sessions'), false, 'skill 不再依赖旧会话路由');
  pass('使用入口注册 connect-remote-control skill，说明 /api/meta、/api/action、/api/actions 与五个工具');

  const sessions = useCtx.toolMap.get('connect_sessions');
  const control = useCtx.toolMap.get('connect_control');
  const actionTool = useCtx.toolMap.get('connect_action');
  const actionsTool = useCtx.toolMap.get('connect_actions');
  const metaTool = useCtx.toolMap.get('connect_meta');
  assert.deepEqual(Object.keys(control.parameters).sort(), ['action', 'args', 'baseUrl', 'command', 'sessionId', 'text']);
  assert.deepEqual(Object.keys(sessions.parameters), ['baseUrl']);
  assert.deepEqual(Object.keys(actionTool.parameters).sort(), ['action', 'baseUrl', 'fields']);
  assert.deepEqual(Object.keys(actionsTool.parameters), ['baseUrl']);
  assert.deepEqual(Object.keys(metaTool.parameters), ['baseUrl']);
  assert.equal(sessions.parameters.baseUrl.required, true);
  assert.equal(control.parameters.baseUrl.required, true);
  assert.equal(actionTool.parameters.baseUrl.required, true);
  assert.equal(actionsTool.parameters.baseUrl.required, true);
  assert.equal(metaTool.parameters.baseUrl.required, true);
  assert.equal(actionTool.parameters.action.required, true);
  assert.notEqual(actionTool.parameters.fields.required, true);
  assert.equal(JSON.stringify(actionTool.parameters).includes('apiKey'), false, '远程控制工具不接受 apiKey');
  assert.match(actionsTool.description, /GET \{baseUrl\}\/api\/actions/);
  assert.match(actionsTool.description, /unchanged/);
  assert.match(metaTool.description, /GET \{baseUrl\}\/api\/meta/);
  assert.match(metaTool.description, /unchanged/);
  const kinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other']);
  assert.ok(kinds.has(control.presentCall({ baseUrl: connect.url, action: 'message', sessionId: 'conv-1' }).kind));
  assert.ok(kinds.has(sessions.presentCall({ baseUrl: connect.url }).kind));
  assert.ok(kinds.has(actionTool.presentCall({ baseUrl: connect.url, action: 'workspaces' }).kind));
  assert.ok(kinds.has(actionsTool.presentCall({ baseUrl: connect.url }).kind));
  assert.ok(kinds.has(metaTool.presentCall({ baseUrl: connect.url }).kind));

  let before = connectRequests.length;
  await assert.rejects(async () => sessions.execute({}, {}), /needs a non-empty baseUrl/);
  await assert.rejects(async () => control.execute({ action: 'message', sessionId: 'conv-1', text: 'x' }, {}), /needs a non-empty baseUrl/);
  await assert.rejects(async () => actionTool.execute({ action: 'workspaces' }, {}), /needs a non-empty baseUrl/);
  await assert.rejects(async () => actionsTool.execute({}, {}), /needs a non-empty baseUrl/);
  await assert.rejects(async () => metaTool.execute({}, {}), /needs a non-empty baseUrl/);
  assert.equal(connectRequests.length, before, '缺 baseUrl 不发请求');
  await assert.rejects(async () => sessions.execute({ baseUrl: 'not a url' }, {}), /must be an http\(s\) URL/);
  assert.equal(connectRequests.length, before, '坏 baseUrl 不发请求');
  let result = await sessions.execute({ baseUrl: connect.url }, {});
  let got = connectRequests[before];
  assert.equal(got.method, 'GET');
  assert.equal(got.url, '/api/meta');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.deepEqual(result, {
    ok: true,
    sessions: [
      { sessionId: 'conv-1', title: 'Verify', workspace: 'D:/verify/one', mode: 'agent', permission: 'ask', busy: false },
      { sessionId: 'conv-2', title: 'Busy', workspace: 'D:/verify/two', mode: 'chat', permission: 'full', busy: true },
      { sessionId: 'conv-3', title: 'No workspace', workspace: '', mode: '', permission: '', busy: false },
    ],
  });
  pass('connect_sessions 请求 GET /api/meta，把 conversations 与 workspaces 整理为原会话摘要');

  before = connectRequests.length;
  result = await actionsTool.execute({ baseUrl: connect.url }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'GET');
  assert.equal(got.url, '/api/actions');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.deepEqual(result, FAKE_ACTIONS);
  pass('connect_actions 请求 GET /api/actions 并原样返回 Connect 动作目录（本地不硬编码动作清单）');

  before = connectRequests.length;
  result = await metaTool.execute({ baseUrl: connect.url }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'GET');
  assert.equal(got.url, '/api/meta');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.deepEqual(result, FAKE_META);
  pass('connect_meta 请求 GET /api/meta 并原样返回完整 meta（本地不裁剪）');

  const savedRemoteKey = process.env.VERIFY_REMOTE_KEY;
  process.env.VERIFY_REMOTE_KEY = LIMITED_REMOTE_TOKEN;
  let limitedMetaResult;
  let limitedSessionsResult;
  try {
    limitedMetaResult = await metaTool.execute({ baseUrl: connect.url }, {});
    limitedSessionsResult = await sessions.execute({ baseUrl: connect.url }, {});
  } finally {
    process.env.VERIFY_REMOTE_KEY = savedRemoteKey;
  }
  assert.deepEqual(limitedMetaResult, LIMITED_META);
  assert.equal(Object.hasOwn(limitedMetaResult, 'conversations'), false, '受限 meta 不包含远端未下发的 conversations');
  assert.deepEqual(limitedSessionsResult, { ok: true, sessions: [] },
    'connect_sessions 只从收到的 meta 整理摘要，不绕过远端权限裁剪');
  pass('无权限 Key 的 meta 字段裁剪由远端决定：connect_meta 原样返回响应，本地不补字段也不判断权限');

  before = connectRequests.length;
  result = await control.execute({ baseUrl: connect.url, action: 'message', sessionId: 'conv-1', text: 'hello from DSH' }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/action');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.equal(got.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(got.rawBody), { action: 'send-message', conversationId: 'conv-1', text: 'hello from DSH' });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'send-message');
  assert.deepEqual(result.received, { action: 'send-message', conversationId: 'conv-1', text: 'hello from DSH' });
  pass('connect_control action=message 走 POST /api/action：send-message + conversationId + text');

  before = connectRequests.length;
  await control.execute({ baseUrl: connect.url, action: 'command', sessionId: 'conv-1', command: 'interrupt', args: '{"label":"checkpoint"}' }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/action');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.deepEqual(JSON.parse(got.rawBody), {
    action: 'session-command-run',
    sessionId: 'conv-1',
    command: 'interrupt',
    args: { label: 'checkpoint' },
  });
  pass('connect_control action=command 走 POST /api/action：session-command-run + sessionId + command + args');

  before = connectRequests.length;
  await control.execute({ baseUrl: connect.url, action: 'stop', sessionId: 'conv-1' }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/action');
  assert.deepEqual(JSON.parse(got.rawBody), { action: 'interrupt', conversationId: 'conv-1' });
  pass('connect_control action=stop 走 POST /api/action：interrupt + conversationId');

  before = connectRequests.length;
  await assert.rejects(control.execute({ baseUrl: connect.url, action: 'settings', sessionId: 'conv-1' }, {}), /message, command or stop/);
  assert.equal(connectRequests.length, before);
  await assert.rejects(control.execute({ baseUrl: connect.url, action: 'message', sessionId: 'conv-1', text: '   ' }, {}), /non-empty text/);
  assert.equal(connectRequests.length, before);
  pass('connect_control 拒绝未知 action 与空 text，未发请求');

  before = connectRequests.length;
  result = await actionTool.execute({
    baseUrl: connect.url,
    action: 'workspace-rename',
    fields: { workspaceId: 'ws-1', name: 'renamed' },
  }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/action');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.equal(got.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(got.rawBody), { workspaceId: 'ws-1', name: 'renamed', action: 'workspace-rename' });
  assert.deepEqual(result, {
    ok: true,
    action: 'workspace-rename',
    received: { workspaceId: 'ws-1', name: 'renamed', action: 'workspace-rename' },
  });
  before = connectRequests.length;
  await actionTool.execute({ baseUrl: connect.url, action: 'workspaces' }, {});
  got = connectRequests[before];
  assert.deepEqual(JSON.parse(got.rawBody), { action: 'workspaces' });
  before = connectRequests.length;
  await actionTool.execute({
    baseUrl: connect.url,
    action: 'session-attributes',
    fields: '{"conversationId":"conv-1","title":"T"}',
  }, {});
  got = connectRequests[before];
  assert.deepEqual(JSON.parse(got.rawBody), { conversationId: 'conv-1', title: 'T', action: 'session-attributes' });
  result = await actionTool.execute({ baseUrl: connect.url, action: 'rejected-action', fields: { conversationId: 'conv-1' } }, {});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'rejected');
  assert.equal(result.error, 'rejected by fake Connect');
  pass('connect_action 把 fields 原样合并 action 后 POST /api/action，并原样返回动作结果');

  before = connectRequests.length;
  await assert.rejects(actionTool.execute({ baseUrl: connect.url, action: '   ' }, {}), /needs a non-empty action/);
  await assert.rejects(actionTool.execute({ baseUrl: connect.url, action: 'workspaces', fields: [] }, {}), /fields must be an object/);
  await assert.rejects(actionTool.execute({ baseUrl: connect.url, action: 'workspaces', fields: 'not json' }, {}),
    /fields must be a JSON object/);
  await assert.rejects(actionTool.execute({ baseUrl: connect.url, action: 'workspaces', fields: { action: 'other' } }, {}),
    /fields must not contain action/);
  assert.equal(connectRequests.length, before);
  pass('connect_action 拒绝空 action、非对象 fields 与 fields 内的 action，未发请求');

  assert.equal(
    connectRequests.every((item) => item.url === '/api/meta' || item.url === '/api/action'
      || item.url === '/api/actions' || item.url === '/api/ea2a/message'),
    true,
    '使用入口只调用新接口，不依赖旧 /api/sessions 路由',
  );
  const catalog = await readJson(connect.url + '/api/actions');
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.body, FAKE_ACTIONS);
  assert.ok(catalog.body.actions.some((row) => row.action === 'send-message'));
  assert.equal((await readJson(connect.url + '/api/sessions')).status, 404, '假服务器的旧路由为 404');
  pass('假 Connect 的 /api/actions 提供动作目录（假服务器定义，connect_actions 原样读取），旧 /api/sessions 路由返回 404 且工具未调用它');

  // 管理入口。
  const adminCtx = fakeCtx();
  contexts.push(adminCtx);
  plugin.apply(adminCtx, {
    mode: 'admin',
    listenHost: '127.0.0.1',
    listenPort: 0,
    adminKeyEnv: 'VERIFY_ADMIN_KEY',
    keyFile: KEY_FILE,
  });
  const adminLine = await waitFor(() => adminCtx.logs.find((line) => line.startsWith('connect admin listening:')));
  const adminPort = Number(/port=(\d+)/.exec(adminLine)[1]);
  const adminBase = 'http://127.0.0.1:' + adminPort;

  async function adminJson(method, pathname, body) {
    const headers = { authorization: 'Bearer ' + ADMIN_TOKEN };
    const init = { method, headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return readJson(adminBase + pathname, init);
  }

  let response = await readJson(adminBase + '/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.service, 'connect-ea2a-admin');
  const pageResponse = await fetch(adminBase + '/');
  assert.equal(pageResponse.status, 200);
  assert.match(pageResponse.headers.get('content-type') || '', /text\/html/);
  const pageText = await pageResponse.text();
  assert.ok(pageText.includes('EA2A Key'));
  assert.ok(pageText.includes('/api/ea2a/keys'));
  assert.equal(pageText.includes(ADMIN_TOKEN), false);
  pass('管理入口提供无鉴权健康检查与本机管理页面，页面不含管理令牌');

  response = await readJson(adminBase + '/api/ea2a/keys');
  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'unauthorized');
  response = await readJson(adminBase + '/api/ea2a/keys', { headers: { authorization: 'Bearer wrong-admin-token' } });
  assert.equal(response.status, 401);
  response = await adminJson('GET', '/api/ea2a/keys');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.keys, []);

  // 接收入口在还没有任何启用 Key 时启动：仍然监听、记录免鉴权警告。
  receiveCtx = fakeCtx();
  contexts.push(receiveCtx);
  receiveCtx.services.set('sessionController', sessionController);
  receiveCtx.services.set('attachments', attachments);
  plugin.apply(receiveCtx, {
    mode: 'receive',
    listenHost: '127.0.0.1',
    listenPort: 0,
    maxBodyBytes: 32768,
    keyFile: KEY_FILE,
  });
  assert.equal(receiveCtx.skillList.length, 1);
  assert.equal(receiveCtx.skillList[0].name, 'connect-ea2a-inbox');
  const receiveLine = await waitFor(() => receiveCtx.logs.find((line) => line.startsWith('connect receive listening:')));
  const recvPort = Number(/port=(\d+)/.exec(receiveLine)[1]);
  recvBase = 'http://127.0.0.1:' + recvPort;
  recvUrl = recvBase + '/api/ea2a/message';
  assert.ok(receiveCtx.logs.some((line) => line.includes(
    'connect receive EA2A is unauthenticated: no enabled EA2A key; configure an API Key through connect-admin first',
  )), '启动时没有启用 Key 必须记录免鉴权警告');

  response = await readJson(recvBase + '/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.service, 'connect-receive');
  assert.equal(response.body.sessionId, null);
  assert.equal(response.body.routing, 'to.sessionId');
  pass('接收入口没有启用 Key 时仍启动并记录免鉴权警告；健康检查与 to.sessionId 路由可用');

  let anonymousBefore = followupCount('dsh-verify-target');
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'anonymous without authorization'), { noAuth: true });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(response.body.accepted, true);
  assert.equal(followupCount('dsh-verify-target'), anonymousBefore + 1);
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'anonymous ignores stale token'), { token: 'stale-token' });
  assert.equal(response.status, 202, '免鉴权时忽略 Authorization，旧/坏令牌不返回 401');
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'anonymous ignores admin token'), { token: ADMIN_TOKEN });
  assert.equal(response.status, 202);
  const otherBeforeAnonymous = followupCount('dsh-verify-other');
  response = await postEnvelope(envelopeFor('dsh-verify-other', 'anonymous can reach other session'), { noAuth: true });
  assert.equal(response.status, 202);
  assert.equal(followupCount('dsh-verify-other'), otherBeforeAnonymous + 1);
  pass('没有启用 Key 时免鉴权：无 Authorization 可投递，旧/坏令牌被忽略，任意已有会话可达');

  const anonEnvelope = envelopeFor('dsh-verify-target', 'anonymous dedupe');
  response = await postEnvelope(anonEnvelope, { noAuth: true });
  assert.equal(response.status, 202);
  const anonBeforeDup = followupCount('dsh-verify-target');
  response = await postEnvelope(anonEnvelope, { noAuth: true });
  assert.equal(response.status, 200);
  assert.equal(response.body.duplicate, true);
  assert.equal(followupCount('dsh-verify-target'), anonBeforeDup);
  pass('免鉴权请求使用独立的匿名去重命名空间：同 id 重复回 200 duplicate 且不重复注入');

  const crudCreated = await adminJson('POST', '/api/ea2a/keys', {
    name: 'crud',
    sessions: { mode: 'allow', list: ['dsh-verify-target'] },
  });
  assert.equal(crudCreated.status, 201);
  assert.equal(crudCreated.body.ok, true);
  const crudKey = crudCreated.body.key;
  const crudToken = crudCreated.body.token;
  assert.match(crudKey.id, /^ck-[0-9a-f]{8}$/);
  assert.match(crudToken, /^ck_[A-Za-z0-9_-]+$/);
  assert.equal(crudKey.name, 'crud');
  assert.equal(crudKey.enabled, true);
  assert.deepEqual(crudKey.sessions, { mode: 'allow', list: ['dsh-verify-target'] });
  assert.equal(Number.isNaN(Date.parse(crudKey.createdAt)), false);
  assert.equal(crudKey.lastUsedAt, '');
  assert.equal(Object.hasOwn(crudKey, 'hash'), false);
  assert.equal(Object.hasOwn(crudKey, 'token'), false);

  let listed = await adminJson('GET', '/api/ea2a/keys');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.keys.length, 1);
  assert.equal(JSON.stringify(listed.body).includes(crudToken), false);
  assert.equal(JSON.stringify(listed.body).includes('sha256:'), false);

  const fileAfterCreate = fs.readFileSync(KEY_FILE, 'utf8');
  assert.equal(fileAfterCreate.includes(crudToken), false);
  const fileDoc = JSON.parse(fileAfterCreate);
  const fileRow = fileDoc.keys.find((row) => row.id === crudKey.id);
  assert.ok(fileRow);
  assert.equal(fileRow.hash, 'sha256:' + createHash('sha256').update(crudToken, 'utf8').digest('hex'));
  assert.equal(fileRow.enabled, true);
  pass('管理 API 创建 Key：令牌只在创建响应出现，文件只存 SHA-256 摘要');

  response = await readJson(adminBase + '/api/ea2a/keys', { headers: { authorization: 'Bearer ' + crudToken } });
  assert.equal(response.status, 401, 'EA2A Key 不能当管理令牌');
  response = await adminJson('PATCH', '/api/ea2a/keys/' + crudKey.id, {
    name: 'crud-renamed',
    sessions: { mode: 'deny', list: ['dsh-verify-other'] },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.key.name, 'crud-renamed');
  assert.deepEqual(response.body.key.sessions, { mode: 'deny', list: ['dsh-verify-other'] });
  assert.equal(JSON.stringify(response.body).includes(crudToken), false);
  response = await adminJson('PATCH', '/api/ea2a/keys/' + crudKey.id, {});
  assert.equal(response.status, 400);
  response = await adminJson('PATCH', '/api/ea2a/keys/ck-00000000', { name: 'x' });
  assert.equal(response.status, 404);
  response = await adminJson('POST', '/api/ea2a/keys/' + crudKey.id + '/disable');
  assert.equal(response.status, 200);
  assert.equal(response.body.key.enabled, false);
  response = await adminJson('POST', '/api/ea2a/keys/' + crudKey.id + '/enable');
  assert.equal(response.status, 200);
  assert.equal(response.body.key.enabled, true);
  pass('管理 API 支持改名、改会话范围、启停、未知 id 404 与空 patch 400');

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'no auth while a key is enabled'), { noAuth: true });
  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'unauthorized');
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'no auth'), { token: 'wrong-token' });
  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'unauthorized');
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'admin token is not an ea2a key'), { token: ADMIN_TOKEN });
  assert.equal(response.status, 401);
  pass('有启用 Key 时：缺失 Authorization、坏令牌与管理令牌回 401');

  response = await adminJson('DELETE', '/api/ea2a/keys/' + crudKey.id);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true, id: crudKey.id });
  response = await adminJson('DELETE', '/api/ea2a/keys/' + crudKey.id);
  assert.equal(response.status, 404);
  listed = await adminJson('GET', '/api/ea2a/keys');
  assert.equal(listed.body.keys.length, 0);
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'crud deleted'), { token: crudToken });
  assert.equal(response.status, 202, '删除最后一把启用 Key 后回到免鉴权');
  assert.equal(response.body.accepted, true);
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'crud deleted no auth'), { noAuth: true });
  assert.equal(response.status, 202);
  pass('管理 API 删除 Key 后立即不存在并 404；删除最后一把启用 Key 后下一次请求回到免鉴权，旧令牌被忽略');

  const allowCreated = await adminJson('POST', '/api/ea2a/keys', {
    name: 'allow-key',
    sessions: { mode: 'allow', list: ['dsh-verify-target'] },
  });
  assert.equal(allowCreated.status, 201);
  const allowKey = allowCreated.body.key;
  const allowToken = allowCreated.body.token;
  allToken = allowToken;

  const allCreated = await adminJson('POST', '/api/ea2a/keys', { name: 'all-key' });
  assert.equal(allCreated.status, 201);
  const allKey = allCreated.body.key;
  allToken = allCreated.body.token;
  assert.deepEqual(allKey.sessions, { mode: 'all', list: [] });

  const denyCreated = await adminJson('POST', '/api/ea2a/keys', {
    name: 'deny-key',
    sessions: { mode: 'deny', list: ['dsh-verify-other'] },
  });
  assert.equal(denyCreated.status, 201);
  const denyKey = denyCreated.body.key;
  const denyToken = denyCreated.body.token;
  pass('管理 API 创建 allow、all、deny 三种会话范围的 Key');

  // 更新范围立即生效，范围判定先于会话存在检查。
  response = await adminJson('PATCH', '/api/ea2a/keys/' + allowKey.id, {
    sessions: { mode: 'allow', list: ['dsh-verify-other'] },
  });
  assert.equal(response.status, 200);
  let beforeResolve = resolveCalls.length;
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'scope denied after update'), { token: allowToken });
  assert.equal(response.status, 403);
  assert.equal(response.body.code, 'forbidden');
  assert.match(response.body.error, /cannot reach session/);
  assert.equal(resolveCalls.length, beforeResolve, '范围拒绝不解析会话');
  response = await adminJson('PATCH', '/api/ea2a/keys/' + allowKey.id, {
    sessions: { mode: 'allow', list: ['dsh-verify-target'] },
  });
  assert.equal(response.status, 200);
  pass('改会话范围立即生效；范围不通过回 403 且不检查会话是否存在');

  response = await adminJson('POST', '/api/ea2a/keys/' + allowKey.id + '/disable');
  assert.equal(response.status, 200);
  assert.equal(response.body.key.enabled, false);
  beforeResolve = resolveCalls.length;
  const targetBeforeDisable = followupCount('dsh-verify-target');
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'disabled'), { token: allowToken });
  assert.equal(response.status, 403);
  assert.equal(response.body.code, 'forbidden');
  assert.match(response.body.error, /disabled/);
  assert.equal(resolveCalls.length, beforeResolve);
  assert.equal(followupCount('dsh-verify-target'), targetBeforeDisable);
  response = await adminJson('POST', '/api/ea2a/keys/' + allowKey.id + '/enable');
  assert.equal(response.status, 200);
  assert.equal(response.body.key.enabled, true);
  pass('停用 Key 立即回 403，不解析会话也不注入；重新启用成功');

  // 基本拒绝与成功路由。
  response = await postEnvelope(envelopeFor('dsh-verify-missing', 'missing'));
  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'not_found');
  assert.match(response.body.error, /session not found/);

  beforeResolve = resolveCalls.length;
  response = await postEnvelope(envelopeFor('dsh-verify-other', 'not allowed'), { token: allowToken });
  assert.equal(response.status, 403);
  assert.equal(resolveCalls.length, beforeResolve);

  response = await postEnvelope(envelopeFor('dsh-verify-other', 'deny list'), { token: denyToken });
  assert.equal(response.status, 403);
  const targetBeforeDenyAllowed = followupCount('dsh-verify-target');
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'not in deny list'), { token: denyToken });
  assert.equal(response.status, 202);
  assert.equal(followupCount('dsh-verify-target'), targetBeforeDenyAllowed + 1);
  pass('不存在的会话回 404；allow 范围外回 403；deny 排除列表回 403 且允许未排除的会话');

  const targetBeforeSuccess = followupCount('dsh-verify-target');
  const successEnvelope = envelopeFor('dsh-verify-target', 'hello via EA2A');
  response = await postEnvelope(successEnvelope);
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(response.body.ok, true);
  assert.equal(response.body.accepted, true);
  assert.equal(response.body.id, successEnvelope.id);
  assert.equal(response.body.sessionId, 'dsh-verify-target');
  assert.equal(followupCount('dsh-verify-target'), targetBeforeSuccess + 1);
  let injected = followups.get('dsh-verify-target').at(-1);
  assert.equal(injected.role, 'user');
  assert.deepEqual(injected.source, { kind: 'user' });
  assert.equal(typeof injected.id, 'string');
  assert.equal(injected.content[0].type, 'text');
  assert.equal(injected.content[0].text,
    '[外部 Agent connect-local/conv-local-1 (Local Agent): sends verification] hello via EA2A');
  pass('任意 to.sessionId 路由到指定 DSH 会话并注入 user 消息，来源标注正确');

  const afterSuccess = followupCount('dsh-verify-target');
  response = await postEnvelope(successEnvelope);
  assert.equal(response.status, 200);
  assert.equal(response.body.duplicate, true);
  assert.equal(response.body.accepted, false);
  assert.equal(followupCount('dsh-verify-target'), afterSuccess);
  response = await postEnvelope({ ...successEnvelope, text: 'different text under same id' });
  assert.equal(response.status, 200);
  assert.equal(followupCount('dsh-verify-target'), afterSuccess);
  pass('同一去重键按 id 幂等：重复回 200 duplicate 且不再注入，不比较正文');

  const otherBeforeSameId = followupCount('dsh-verify-other');
  response = await postEnvelope({ ...successEnvelope, to: { sessionId: 'dsh-verify-other' } });
  assert.equal(response.status, 202);
  assert.equal(followupCount('dsh-verify-other'), otherBeforeSameId + 1);
  pass('同一 id 发往另一个目标会话是独立消息（去重键含 to.sessionId）');

  // 并发同 id：一个 202，一个 200 duplicate，只注入一次。
  const concurrentEnvelope = envelopeFor('dsh-verify-target', 'concurrent message');
  const beforeConcurrent = followupCount('dsh-verify-target');
  const concurrentResults = await Promise.all([
    postEnvelope(concurrentEnvelope),
    postEnvelope(concurrentEnvelope),
  ]);
  assert.deepEqual(concurrentResults.map((item) => item.status).sort(), [200, 202]);
  assert.equal(followupCount('dsh-verify-target'), beforeConcurrent + 1);
  assert.equal(concurrentResults.filter((item) => item.body.duplicate === true).length, 1);
  pass('并发同一 id：首投在途时等待结果，只注入一次，另一请求回 200 duplicate');

  // 可恢复（离线）会话。
  assert.equal(liveAgents.has('dsh-verify-cold'), false);
  const coldBefore = followupCount('dsh-verify-cold');
  response = await postEnvelope(envelopeFor('dsh-verify-cold', 'cold session'));
  assert.equal(response.status, 202);
  assert.equal(liveAgents.has('dsh-verify-cold'), true);
  assert.equal(followupCount('dsh-verify-cold'), coldBefore + 1);
  pass('已持久化但离线的会话经 sessionController 恢复后投递');

  // 图片。
  const imageEnvelope = envelopeFor('dsh-verify-target', '', {
    images: [{ name: 'a.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AA==' }],
  });
  const imagesBefore = savedImages.length;
  const targetBeforeImage = followupCount('dsh-verify-target');
  response = await postEnvelope(imageEnvelope);
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(savedImages.length, imagesBefore + 1);
  assert.equal(savedImages[imagesBefore].mediaType, 'image/png');
  assert.equal(savedImages[imagesBefore].data.length, 1);
  assert.equal(followupCount('dsh-verify-target'), targetBeforeImage + 1);
  injected = followups.get('dsh-verify-target').at(-1);
  assert.ok(injected.content.some((block) => block.type === 'image' && block.attachment));
  assert.ok(injected.content[0].text.includes('[外部 Agent connect-local/conv-local-1'));
  pass('图片消息转成 DSH 图像附件并随同一条 user 消息注入');

  const anonymousEnvelope = {
    version: 1,
    id: newEnvelopeId(),
    to: { sessionId: 'dsh-verify-target' },
    text: 'anonymous message without idempotency header',
  };
  response = await postEnvelope(anonymousEnvelope, { noIdempotency: true });
  assert.equal(response.status, 202);
  injected = followups.get('dsh-verify-target').at(-1);
  assert.ok(injected.content[0].text.includes('未知的外部 Agent'));
  pass('省略 from 与 Idempotency-Key 的合法信封被接受，来源标为未知外部 Agent');

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'bad image', {
    images: [{ name: 'a.png', mime: 'image/png', dataUrl: 'data:image/jpeg;base64,AA==' }],
  }));
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'invalid_envelope');
  pass('图片 mime 与 dataUrl 不一致回 400');

  // 信封、请求体与幂等头拒绝。
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x'), { headers: { 'idempotency-key': 'other-id' } });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'idempotency_mismatch');

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x', { version: 2 }));
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'invalid_envelope');
  assert.match(response.body.error, /version must be 1/);

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x', { extra: true }));
  assert.equal(response.status, 400);
  assert.match(response.body.error, /unknown field: extra/);

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x', {
    from: { instance: 'connect-local', agent: 'conv-local-1', address: '127.0.0.1' },
  }));
  assert.equal(response.status, 400);
  assert.match(response.body.error, /from\.address/);

  response = await postEnvelope(envelopeFor('dsh-verify-target', '   '));
  assert.equal(response.status, 400);
  assert.match(response.body.error, /non-empty/);

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x', { to: { sessionId: 'bad/id' } }));
  assert.equal(response.status, 400);
  assert.match(response.body.error, /to\.sessionId/);

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x', { to: { sessionId: 'dsh-verify-target', agent: 'x' } }));
  assert.equal(response.status, 400);

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x'), { headers: { 'content-type': 'application/jsonp' } });
  assert.equal(response.status, 415);
  assert.equal(response.body.code, 'unsupported_media_type');

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x'), { rawBody: 'not json' });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'invalid_json');

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'x'), { rawBody: JSON.stringify({ pad: 'a'.repeat(40000) }) });
  assert.equal(response.status, 413);
  assert.equal(response.body.code, 'payload_too_large');

  response = await readJson(recvUrl, { method: 'GET', headers: { authorization: 'Bearer ' + allToken } });
  assert.equal(response.status, 405);
  response = await readJson(recvBase + '/api/not-a-route');
  assert.equal(response.status, 404);
  pass('接收入口拒绝坏版本、未知字段、from.address、坏 to、坏内容类型、坏 JSON、超大请求体与错方法');

  // 最近使用时间：认证通过后更新并写回文件。
  listed = await adminJson('GET', '/api/ea2a/keys');
  const allowListed = listed.body.keys.find((key) => key.id === allowKey.id);
  const allListed = listed.body.keys.find((key) => key.id === allKey.id);
  const denyListed = listed.body.keys.find((key) => key.id === denyKey.id);
  assert.ok(allowListed.lastUsedAt);
  assert.ok(!Number.isNaN(Date.parse(allowListed.lastUsedAt)));
  assert.ok(allListed.lastUsedAt);
  assert.ok(denyListed.lastUsedAt);
  const fileAfterUse = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  assert.equal(fileAfterUse.keys.find((row) => row.id === allowKey.id).lastUsedAt, allowListed.lastUsedAt);
  pass('认证成功后更新 lastUsedAt 并写回 Key 文件');

  // 只启用 admin 入口就能创建 Key；随后再启用 receive 入口，Key 可以立即使用。
  const standaloneFile = path.join(tmpDir, 'standalone-keys.json');
  const standaloneAdminCtx = fakeCtx();
  contexts.push(standaloneAdminCtx);
  plugin.apply(standaloneAdminCtx, {
    mode: 'admin',
    listenHost: '127.0.0.1',
    listenPort: 0,
    adminKeyEnv: 'VERIFY_ADMIN_KEY',
    keyFile: standaloneFile,
  });
  const standaloneAdminLine = await waitFor(() => standaloneAdminCtx.logs.find(
    (line) => line.startsWith('connect admin listening:'),
  ));
  const standaloneAdminBase = 'http://127.0.0.1:' + Number(/port=(\d+)/.exec(standaloneAdminLine)[1]);
  const standaloneCreated = await readJson(standaloneAdminBase + '/api/ea2a/keys', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ADMIN_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'admin-first', sessions: { mode: 'all', list: [] } }),
  });
  assert.equal(standaloneCreated.status, 201, JSON.stringify(standaloneCreated.body));
  const standaloneKey = standaloneCreated.body.key;
  const standaloneToken = standaloneCreated.body.token;
  assert.equal(fs.existsSync(standaloneFile), true, '只有 admin 入口时 Key 已写入文件');

  const standaloneCtx = fakeCtx();
  contexts.push(standaloneCtx);
  standaloneCtx.services.set('sessionController', sessionController);
  standaloneCtx.services.set('attachments', attachments);
  plugin.apply(standaloneCtx, {
    mode: 'receive',
    listenHost: '127.0.0.1',
    listenPort: 0,
    maxBodyBytes: 32768,
    keyFile: standaloneFile,
  });
  const standaloneLine = await waitFor(() => standaloneCtx.logs.find(
    (line) => line.startsWith('connect receive listening:'),
  ));
  const standaloneBase = 'http://127.0.0.1:' + Number(/port=(\d+)/.exec(standaloneLine)[1]);
  const standaloneUrl = standaloneBase + '/api/ea2a/message';

  response = await postEnvelopeAt(standaloneUrl, envelopeFor('dsh-verify-target', 'standalone no auth'), { noAuth: true });
  assert.equal(response.status, 401);
  response = await postEnvelopeAt(standaloneUrl, envelopeFor('dsh-verify-target', 'standalone with admin-first key'), { token: standaloneToken });
  assert.equal(response.status, 202);
  pass('只启用 connect-admin 即可创建 Key（不依赖 receive）；之后再启用 receive，Key 可以投递');

  const standaloneKeys = () => readJson(standaloneAdminBase + '/api/ea2a/keys', {
    headers: { authorization: 'Bearer ' + ADMIN_TOKEN },
  });
  let standaloneList = await standaloneKeys();
  const standaloneUsedBeforeDisable = standaloneList.body.keys.find((key) => key.id === standaloneKey.id).lastUsedAt;
  assert.ok(standaloneUsedBeforeDisable);

  response = await readJson(standaloneAdminBase + '/api/ea2a/keys/' + standaloneKey.id + '/disable', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ADMIN_TOKEN },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.key.enabled, false);
  const targetBeforeStandaloneAnon = followupCount('dsh-verify-target');
  response = await postEnvelopeAt(standaloneUrl, envelopeFor('dsh-verify-target', 'standalone anonymous after disable'), { noAuth: true });
  assert.equal(response.status, 202);
  assert.equal(followupCount('dsh-verify-target'), targetBeforeStandaloneAnon + 1);
  response = await postEnvelopeAt(standaloneUrl, envelopeFor('dsh-verify-target', 'standalone disabled token ignored'), { token: standaloneToken });
  assert.equal(response.status, 202);
  standaloneList = await standaloneKeys();
  assert.equal(standaloneList.body.keys.find((key) => key.id === standaloneKey.id).lastUsedAt, standaloneUsedBeforeDisable,
    '免鉴权或停用 Key 被忽略的请求不能更新 lastUsedAt');
  assert.equal(standaloneList.body.keys.find((key) => key.id === standaloneKey.id).enabled, false, '停用的 Key 仍保留在表中');
  pass('全部 Key 停用后回到免鉴权：无 Authorization 与旧令牌都接受，lastUsedAt 不变，停用 Key 仍保留');

  // 匿名在途请求与新启用 Key 的同 id 请求分属不同去重命名空间，后者不等待前者。
  const slowAgent = agentOf('dsh-verify-slow');
  const slowOriginalFollowup = slowAgent.followup.bind(slowAgent);
  let slowStarted = false;
  let releaseSlow = null;
  let slowBlocked = false;
  slowAgent.followup = async (message) => {
    if (!slowBlocked) {
      slowBlocked = true;
      slowStarted = true;
      await new Promise((resolve) => { releaseSlow = resolve; });
    }
    return slowOriginalFollowup(message);
  };
  const slowEnvelope = envelopeFor('dsh-verify-slow', 'anonymous in flight before authentication is enabled');
  const slowBefore = followupCount('dsh-verify-slow');
  const anonymousPending = postEnvelopeAt(standaloneUrl, slowEnvelope, { noAuth: true });
  await waitFor(() => slowStarted);

  response = await readJson(standaloneAdminBase + '/api/ea2a/keys/' + standaloneKey.id + '/enable', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ADMIN_TOKEN },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.key.enabled, true);
  response = await postEnvelopeAt(standaloneUrl, envelopeFor('dsh-verify-target', 'auth restored'), { noAuth: true });
  assert.equal(response.status, 401);

  let authenticatedSlow;
  try {
    authenticatedSlow = await within(
      postEnvelopeAt(standaloneUrl, slowEnvelope, { token: standaloneToken }),
      3000,
      'authenticated request with the same dedupe tuple while anonymous request is in flight',
    );
    assert.equal(authenticatedSlow.status, 202, JSON.stringify(authenticatedSlow.body));
    assert.equal(authenticatedSlow.body.accepted, true);
  } finally {
    if (releaseSlow) releaseSlow();
  }
  response = await within(anonymousPending, 3000, 'anonymous in-flight request completion');
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(followupCount('dsh-verify-slow'), slowBefore + 2);
  standaloneList = await standaloneKeys();
  assert.notEqual(standaloneList.body.keys.find((key) => key.id === standaloneKey.id).lastUsedAt, standaloneUsedBeforeDisable,
    '真实 Key 请求继续更新 lastUsedAt');
  slowAgent.followup = slowOriginalFollowup;
  pass('重新启用 Key 后缺 Authorization 回 401；匿名在途同 id 请求不阻塞新 Key 请求，两者各注入一次');

  // 通信入口：from 自动取调用会话。
  const senderAgent = agentOf('dsh-sender-1');
  const signal = new AbortController().signal;
  const exec = { agent: senderAgent, signal };
  const commCtx = fakeCtx();
  contexts.push(commCtx);
  commCtx.services.set('sessionQuery', sessionQuery);
  plugin.apply(commCtx, {
    mode: 'comm',
    instanceName: 'dsh-verify',
    timeoutMs: 5000,
  });
  assert.deepEqual([...commCtx.toolMap.keys()], ['connect_comm']);
  assert.equal(commCtx.skillList.length, 1);
  assert.equal(commCtx.skillList[0].name, 'connect-ea2a-outbound');
  const comm = commCtx.toolMap.get('connect_comm');
  assert.deepEqual(Object.keys(comm.parameters).sort(),
    ['about', 'apiKey', 'baseUrl', 'id', 'images', 'replyTo', 'sessionId', 'text']);
  assert.equal(comm.parameters.baseUrl.required, true);
  assert.notEqual(comm.parameters.apiKey.required, true);
  assert.match(comm.parameters.apiKey.description, /secret/i);
  assert.match(comm.description, /apiKey/);
  assert.equal(JSON.stringify(comm.parameters).includes('commKeyEnv'), false);
  assert.ok(kinds.has(comm.presentCall({ baseUrl: connect.url, sessionId: 'conv-1' }).kind));
  pass('通信入口参数新增可选 apiKey（不再有 commKeyEnv 配置），注册 connect-ea2a-outbound skill');

  before = connectRequests.length;
  await assert.rejects(comm.execute({ sessionId: 'conv-1', text: 'x' }, exec), /needs a non-empty baseUrl/);
  assert.equal(connectRequests.length, before);
  await assert.rejects(comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'x' }, {}), /calling DSH session/);
  assert.equal(connectRequests.length, before);
  pass('connect_comm 每次必传 baseUrl；没有调用会话时拒绝发送');

  before = connectRequests.length;
  result = await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'no apiKey header' }, exec);
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/ea2a/message');
  assert.equal(got.headers.authorization, undefined, '省略 apiKey 时不发送 Authorization 头');
  assert.equal(result.status, 202);
  before = connectRequests.length;
  await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'empty apiKey header', apiKey: '' }, exec);
  got = connectRequests[before];
  assert.equal(got.headers.authorization, undefined, '空 apiKey 时不发送 Authorization 头');
  pass('connect_comm 省略或传空 apiKey 时请求不带 Authorization 头，也不调用 keyEnv/tokenOf');

  const images = [{ name: 'a.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AA==' }];
  before = connectRequests.length;
  result = await comm.execute({
    baseUrl: connect.url,
    apiKey: allowToken,
    sessionId: 'conv-1',
    text: 'hello Connect',
    about: 'runs verification',
    replyTo: 'msg-previous',
    images,
  }, exec);
  got = connectRequests[before];
  let sent = JSON.parse(got.rawBody);
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/ea2a/message');
  assert.equal(got.headers.authorization, 'Bearer ' + allowToken);
  assert.equal(got.rawBody.includes(allowToken), false, 'apiKey 不进入信封与 id');
  assert.equal(got.headers['content-type'], 'application/json');
  assert.equal(got.headers['idempotency-key'], sent.id);
  assert.match(sent.id, /^msg-[A-Za-z0-9._:-]{1,196}$/);
  assert.equal(sent.version, 1);
  assert.deepEqual(sent.from, {
    instance: 'dsh-verify',
    agent: 'dsh-sender-1',
    name: '发件会话',
    about: 'runs verification',
  });
  assert.deepEqual(sent.to, { sessionId: 'conv-1' });
  assert.equal(sent.text, 'hello Connect');
  assert.deepEqual(sent.images, images);
  assert.equal(sent.replyTo, 'msg-previous');
  assert.equal(typeof sent.t, 'string');
  assert.deepEqual(Object.keys(sent).sort(), ['from', 'id', 'images', 'replyTo', 't', 'text', 'to', 'version']);
  assert.equal(result.status, 202);
  assert.equal(result.accepted, true);
  assert.equal(result.id, sent.id);
  assert.equal(JSON.stringify(result).includes(allowToken), false, 'apiKey 不进入回执');
  pass('connect_comm 带 apiKey 时发送 Bearer 请求头；用 EA2A v1 信封 POST /api/ea2a/message，from 取当前 DSH 会话 ID 与标题');

  before = connectRequests.length;
  result = await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'duplicate check' }, exec);
  assert.equal(result.status, 200);
  assert.equal(result.duplicate, true);
  assert.equal(result.accepted, false);
  pass('connect_comm 返回 200 duplicate 时保留响应字段与 status');

  let rejected = null;
  try {
    await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'unauthorized check', apiKey: allowToken }, exec);
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected && /Connect HTTP 401/.test(rejected.message), '401 应转成可读错误');
  assert.equal(rejected.message.includes(allowToken), false, '错误不带令牌');
  rejected = null;
  try {
    await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'echo unauthorized check', apiKey: COMM_SECRET }, exec);
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected && /Connect HTTP 401/.test(rejected.message), '401 应转成可读错误');
  assert.equal(rejected.message.includes(COMM_SECRET), false, '服务端回显 Authorization 时错误文本也不含 apiKey');
  assert.match(rejected.message, /\[redacted\]/);
  pass('connect_comm 把 401 变成错误；错误文本不回显 apiKey，服务端回显 Authorization 时也会遮蔽');

  // 默认 comm 配置、没有标题时的回退。
  const commDefaultCtx = fakeCtx();
  contexts.push(commDefaultCtx);
  plugin.apply(commDefaultCtx, { mode: 'comm' });
  const fallbackAgent = {
    id: 'dsh-unlisted-sender',
    session: { id: 'dsh-unlisted-sender', header: { id: 'dsh-unlisted-sender' } },
  };
  before = connectRequests.length;
  await commDefaultCtx.toolMap.get('connect_comm').execute(
    { baseUrl: connect.url, sessionId: 'conv-1', text: 'minimal envelope' },
    { agent: fallbackAgent, signal },
  );
  got = connectRequests[before];
  sent = JSON.parse(got.rawBody);
  assert.equal(got.headers.authorization, undefined, '默认配置没有发送方 Key，省略 apiKey 不带 Authorization');
  assert.deepEqual(sent.from, {
    instance: 'dsh',
    agent: 'dsh-unlisted-sender',
    name: 'dsh-unlisted-sender',
  });
  assert.deepEqual(Object.keys(sent).sort(), ['from', 'id', 't', 'text', 'to', 'version']);
  assert.equal(sent.id.includes('undefined'), false);
  pass('connect_comm 默认 instanceName=dsh；没有标题时 from.name 回退到会话 ID；默认无 Authorization 头');

  before = connectRequests.length;
  result = await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'idempotent retry', id: 'msg-retry-0001' }, exec);
  got = connectRequests[before];
  sent = JSON.parse(got.rawBody);
  assert.equal(sent.id, 'msg-retry-0001');
  assert.equal(got.headers['idempotency-key'], 'msg-retry-0001');
  pass('connect_comm 可复用调用方给出的 id，Idempotency-Key 与信封 id 一致');

  // DSH 自己给另一个 DSH 会话发送：同一个标准 HTTP 接口与 Key 表鉴权。
  const targetBeforeRoundtrip = followupCount('dsh-verify-target');
  result = await comm.execute({
    baseUrl: recvBase,
    apiKey: allowToken,
    sessionId: 'dsh-verify-target',
    text: 'hello via DSH',
    about: 'self description',
    id: 'msg-verify-roundtrip-1',
  }, exec);
  assert.equal(result.status, 202);
  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
  assert.equal(result.id, 'msg-verify-roundtrip-1');
  assert.equal(result.sessionId, 'dsh-verify-target');
  assert.equal(followupCount('dsh-verify-target'), targetBeforeRoundtrip + 1);
  injected = followups.get('dsh-verify-target').at(-1);
  assert.equal(injected.content[0].text,
    '[外部 Agent dsh-verify/dsh-sender-1 (发件会话): self description] hello via DSH');
  pass('DSH 自己经 connect_comm 与接收 HTTP 服务向另一个 DSH 会话往返成功');

  // 默认通信的 skill 与实际语义一致。
  const commSkill = commCtx.skillList[0].content;
  const receiveSkill = receiveCtx.skillList[0].content;
  assert.match(commSkill, /connect_comm\(\{ baseUrl, apiKey, sessionId/);
  assert.match(commSkill, /apiKey：可选的 EA2A API Key/);
  assert.match(commSkill, /非空时请求头带 Authorization: Bearer <apiKey>/);
  assert.match(commSkill, /省略或空字符串时/);
  assert.match(commSkill, /不带 Authorization 头/);
  assert.match(commSkill, /apiKey 是秘密/);
  assert.match(commSkill, /不读环境变量/);
  assert.match(commSkill, /每次调用必须传 baseUrl/);
  assert.match(commSkill, /from\.agent 是当前 DSH 会话 ID/);
  assert.match(commSkill, /from\.name 是该会话的当前标题/);
  assert.match(commSkill, /from\.about 取 about 参数/);
  assert.match(commSkill, /发给本 DSH 时/);
  assert.match(commSkill, /EA2A Key 表/);
  assert.match(commSkill, /200.*duplicate/);
  assert.match(commSkill, /Idempotency-Key/);
  assert.equal(/from\.instance \/ from\.agent \/ from\.name 由插件配置/.test(commSkill), false);
  assert.equal(commSkill.includes('commKeyEnv'), false);
  assert.match(receiveSkill, /没有固定 inbox/);
  assert.match(receiveSkill, /to\.sessionId/);
  assert.match(receiveSkill, /EA2A Key 表/);
  assert.match(receiveSkill, /没有启用 Key/);
  assert.match(receiveSkill, /免鉴权/);
  assert.match(receiveSkill, /enabled=true/);
  assert.match(receiveSkill, /connect-admin/);
  assert.match(receiveSkill, /匿名命名空间/);
  assert.match(receiveSkill, /all\/allow\/deny/);
  assert.match(receiveSkill, /403/);
  assert.match(receiveSkill, /404/);
  assert.match(receiveSkill, /409/);
  assert.match(receiveSkill, /202/);
  assert.match(receiveSkill, /200/);
  assert.equal(receiveSkill.includes('commKeyEnv'), false);
  assert.match(comm.description, /calling DSH session/);
  assert.match(comm.description, /Optional apiKey/);
  assert.match(comm.description, /secret/);
  assert.match(receiveCtx.skillList[0].description, /to\.sessionId/);
  assert.match(receiveCtx.skillList[0].description, /unauthenticated/i);
  pass('三个 skill 的关键事实与实现一致（可选 apiKey、免鉴权开关、Key 表范围、新接口与状态码）');

  // 日志不含令牌。
  const allLogs = JSON.stringify([
    adminCtx.logs,
    receiveCtx.logs,
    useCtx.logs,
    commCtx.logs,
    standaloneAdminCtx.logs,
    standaloneCtx.logs,
  ]);
  assert.equal(allLogs.includes(REMOTE_TOKEN), false);
  assert.equal(allLogs.includes(ADMIN_TOKEN), false);
  assert.equal(allLogs.includes(allowToken), false);
  assert.equal(allLogs.includes(crudToken), false);
  assert.equal(allLogs.includes(standaloneToken), false);
  assert.equal(allLogs.includes(COMM_SECRET), false);
  assert.equal(allLogs.includes('sha256:'), false);
  pass('管理、接收与工具日志不含令牌、摘要与 apiKey');

  // 旧配置和不再支持的配置明确报错。
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'use', baseUrl: connect.url, keyEnv: 'VERIFY_REMOTE_KEY' }),
    /baseUrl is no longer accepted/,
    '旧配置字段 baseUrl 必须被拒绝',
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'comm', commBaseUrl: connect.url }),
    /commBaseUrl is no longer accepted/,
    '旧配置字段 commBaseUrl 必须被拒绝',
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'receive', sessionId: 'dsh-verify-inbox' }),
    /sessionId is no longer accepted/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'receive', provider: 'deepseek' }),
    /provider is no longer accepted/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'comm', agentId: 'agent-7' }),
    /agentId is no longer accepted/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'comm', agentName: 'Verify Agent' }),
    /agentName is no longer accepted/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'comm', unexpected: true }),
    /not supported in mode comm/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'receive', unexpected: true }),
    /not supported in mode receive/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'use', listenPort: 3421 }),
    /not supported in mode use/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'use', keyEnv: '' }),
    /config\.keyEnv must be a non-empty string/,
  );
  pass('旧配置字段与不合当前模式的配置键在启动时报错');

  // 版本与文档一致性。
  const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.peerDependencies['@deepseek-ai/dsh-tools'], '^0.3.0-rc.2');
  assert.equal(packageJson.engines.dsh, '^0.3.0-rc.2');
  assert.ok(Array.isArray(packageJson.files));
  assert.ok(packageJson.files.includes('lib'));
  assert.ok(packageJson.files.includes('index.js'));
  assert.equal(packageJson.icon, undefined);
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('0.3.0-rc.2'));
  assert.equal(readme.includes('0.2.1-rc.5'), false);
  assert.ok(readme.includes('CONNECT_ADMIN_KEY'));
  assert.ok(readme.includes('to.sessionId'));
  assert.ok(readme.includes('include:connect-admin'));
  assert.ok(readme.includes('apiKey'));
  assert.ok(readme.includes('connect_action'));
  assert.ok(readme.includes('connect_actions'));
  assert.ok(readme.includes('connect_meta'));
  assert.ok(readme.includes('/api/meta'));
  assert.ok(readme.includes('/api/action'));
  assert.ok(readme.includes('/api/actions'));
  assert.ok(readme.includes('免鉴权'));
  assert.ok(readme.includes('connect-admin'));
  assert.equal(readme.includes('commKeyEnv'), false);
  assert.equal(readme.includes('CONNECT_COMM_KEY'), false);
  const patchText = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.ok(patchText.includes('mode: \'admin\''));
  assert.ok(patchText.includes('mode: \'comm\''));
  assert.equal(patchText.includes('commKeyEnv'), false);
  const zhLocale = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  const enLocale = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'));
  assert.match(zhLocale.meta.description, /API Key/);
  assert.match(zhLocale.meta.description, /先/);
  assert.match(enLocale.meta.description, /API Key/);
  assert.match(enLocale.meta.description, /before enabling EA2A receive/);
  for (const skill of [remoteSkill, commCtx.skillList[0], receiveCtx.skillList[0]]) {
    assert.equal(skill.content.includes('commKeyEnv'), false);
    assert.equal(skill.content.includes('/api/sessions'), false);
  }
  pass('package.json、README、locale、三份 skill 与 cordis.patch.yml 对齐可选 apiKey、免鉴权与四入口说明，且未恢复 icon');
} finally {
  for (const ctx of [...contexts].reverse()) await disposeCtx(ctx);
  connect.server.closeAllConnections();
  await new Promise((resolve) => connect.server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

process.stdout.write('verify: ' + passed + ' groups passed\n');
