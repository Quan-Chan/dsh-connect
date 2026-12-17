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
const ADMIN_TOKEN = 'adm_verify_admin_token';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-connect-verify-'));
const KEY_FILE = path.join(tmpDir, 'ea2a-keys.json');
process.env.VERIFY_REMOTE_KEY = REMOTE_TOKEN;
process.env.VERIFY_ADMIN_KEY = ADMIN_TOKEN;
delete process.env.VERIFY_COMM_KEY;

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
  if (req.method === 'GET' && req.url === '/api/sessions') {
    reply(res, 200, { ok: true, sessions: [{ sessionId: 'conv-1', title: 'Verify', workspace: '', mode: '', permission: '', busy: false }] });
    return;
  }
  if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/messages$/.test(req.url)) {
    reply(res, 202, { ok: true, accepted: true });
    return;
  }
  if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/commands$/.test(req.url)) {
    reply(res, 202, { ok: true, result: { ok: true, action: 'session-command-run' } });
    return;
  }
  if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/stop$/.test(req.url)) {
    reply(res, 202, { ok: true });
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
const targetIds = ['dsh-verify-target', 'dsh-verify-other', 'dsh-verify-cold', 'dsh-sender-1'];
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

function postEnvelope(envelope, options = {}) {
  const headers = {
    authorization: 'Bearer ' + (options.token === undefined ? allToken : options.token),
    'content-type': 'application/json',
    ...(options.noIdempotency ? {} : { 'idempotency-key': envelope.id }),
    ...(options.headers || {}),
  };
  return readJson(recvUrl, {
    method: options.method || 'POST',
    headers,
    body: options.rawBody !== undefined ? options.rawBody : JSON.stringify(envelope),
  });
}

try {
  assert.equal(plugin.name, 'connect');
  assert.deepEqual(plugin.inject, ['tools', 'skills']);

  // 使用入口：原有远程控制行为。
  const useCtx = fakeCtx();
  contexts.push(useCtx);
  plugin.apply(useCtx, { mode: 'use', keyEnv: 'VERIFY_REMOTE_KEY' });
  assert.deepEqual([...useCtx.toolMap.keys()].sort(), ['connect_control', 'connect_sessions']);
  assert.equal(useCtx.skillList.length, 1);
  assert.equal(useCtx.skillList[0].name, 'connect-remote-control');
  assert.match(useCtx.skillList[0].content, /connect_sessions\(\{ baseUrl \}\)/);
  assert.match(useCtx.skillList[0].content, /connect_control\(\{ baseUrl, action, sessionId/);
  assert.match(useCtx.skillList[0].content, /每次调用都必须传 baseUrl/);
  assert.equal(useCtx.skillList[0].source, 'bundled');
  pass('使用入口注册 connect-remote-control skill，讲清每次传入 baseUrl 与两个工具的用法');

  const sessions = useCtx.toolMap.get('connect_sessions');
  const control = useCtx.toolMap.get('connect_control');
  assert.deepEqual(Object.keys(control.parameters).sort(), ['action', 'args', 'baseUrl', 'command', 'sessionId', 'text']);
  assert.deepEqual(Object.keys(sessions.parameters), ['baseUrl']);
  assert.equal(sessions.parameters.baseUrl.required, true);
  assert.equal(control.parameters.baseUrl.required, true);
  const kinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other']);
  assert.ok(kinds.has(control.presentCall({ baseUrl: connect.url, action: 'message', sessionId: 'conv-1' }).kind));
  assert.ok(kinds.has(sessions.presentCall({ baseUrl: connect.url }).kind));

  let before = connectRequests.length;
  await assert.rejects(async () => sessions.execute({}, {}), /needs a non-empty baseUrl/);
  await assert.rejects(async () => control.execute({ action: 'message', sessionId: 'conv-1', text: 'x' }, {}), /needs a non-empty baseUrl/);
  assert.equal(connectRequests.length, before, '缺 baseUrl 不发请求');
  await assert.rejects(async () => sessions.execute({ baseUrl: 'not a url' }, {}), /must be an http\(s\) URL/);
  assert.equal(connectRequests.length, before, '坏 baseUrl 不发请求');
  let result = await sessions.execute({ baseUrl: connect.url }, {});
  let got = connectRequests[before];
  assert.equal(got.method, 'GET');
  assert.equal(got.url, '/api/sessions');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.equal(result.sessions[0].sessionId, 'conv-1');
  pass('connect_sessions 发出 GET /api/sessions 并带远程控制 Bearer');

  before = connectRequests.length;
  await control.execute({ baseUrl: connect.url, action: 'message', sessionId: 'conv-1', text: 'hello from DSH' }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/sessions/conv-1/messages');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.equal(got.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(got.rawBody), { text: 'hello from DSH' });
  pass('connect_control action=message 发出 POST /api/sessions/:id/messages {text}');

  before = connectRequests.length;
  await control.execute({ baseUrl: connect.url, action: 'command', sessionId: 'conv-1', command: 'interrupt', args: '{"label":"checkpoint"}' }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/sessions/conv-1/commands');
  assert.equal(got.headers.authorization, 'Bearer ' + REMOTE_TOKEN);
  assert.deepEqual(JSON.parse(got.rawBody), { command: 'interrupt', args: { label: 'checkpoint' } });
  pass('connect_control action=command 发出 POST /api/sessions/:id/commands {command,args}');

  before = connectRequests.length;
  await control.execute({ baseUrl: connect.url, action: 'stop', sessionId: 'conv-1' }, {});
  got = connectRequests[before];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/sessions/conv-1/stop');
  assert.deepEqual(JSON.parse(got.rawBody), {});
  pass('connect_control action=stop 发出 POST /api/sessions/:id/stop');

  before = connectRequests.length;
  await assert.rejects(control.execute({ baseUrl: connect.url, action: 'settings', sessionId: 'conv-1' }, {}), /message, command or stop/);
  assert.equal(connectRequests.length, before);
  await assert.rejects(control.execute({ baseUrl: connect.url, action: 'message', sessionId: 'conv-1', text: '   ' }, {}), /non-empty text/);
  assert.equal(connectRequests.length, before);
  pass('connect_control 拒绝未知 action 与空 text，未发请求');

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

  // 接收入口。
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

  response = await readJson(recvBase + '/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.service, 'connect-receive');
  assert.equal(response.body.sessionId, null);
  assert.equal(response.body.routing, 'to.sessionId');
  pass('接收入口 GET /api/health 返回服务与 to.sessionId 路由（无固定会话）');

  response = await postEnvelope(envelopeFor('dsh-verify-target', 'no auth'), { token: 'wrong-token' });
  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'unauthorized');
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'admin token is not an ea2a key'), { token: ADMIN_TOKEN });
  assert.equal(response.status, 401);
  pass('接收入口只接受 EA2A Key；坏令牌与管理令牌回 401');

  response = await adminJson('DELETE', '/api/ea2a/keys/' + crudKey.id);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true, id: crudKey.id });
  response = await adminJson('DELETE', '/api/ea2a/keys/' + crudKey.id);
  assert.equal(response.status, 404);
  listed = await adminJson('GET', '/api/ea2a/keys');
  assert.equal(listed.body.keys.length, 0);
  response = await postEnvelope(envelopeFor('dsh-verify-target', 'crud deleted'), { token: crudToken });
  assert.equal(response.status, 401);
  pass('管理 API 删除 Key，删除后立即不存在并回 404');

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
  process.env.VERIFY_COMM_KEY = allowToken;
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

  // 通信入口：from 自动取调用会话。
  const senderAgent = agentOf('dsh-sender-1');
  const signal = new AbortController().signal;
  const exec = { agent: senderAgent, signal };
  const commCtx = fakeCtx();
  contexts.push(commCtx);
  commCtx.services.set('sessionQuery', sessionQuery);
  plugin.apply(commCtx, {
    mode: 'comm',
    commKeyEnv: 'VERIFY_COMM_KEY',
    instanceName: 'dsh-verify',
    timeoutMs: 5000,
  });
  assert.deepEqual([...commCtx.toolMap.keys()], ['connect_comm']);
  assert.equal(commCtx.skillList.length, 1);
  assert.equal(commCtx.skillList[0].name, 'connect-ea2a-outbound');
  const comm = commCtx.toolMap.get('connect_comm');
  assert.deepEqual(Object.keys(comm.parameters).sort(),
    ['about', 'baseUrl', 'id', 'images', 'replyTo', 'sessionId', 'text']);
  assert.equal(comm.parameters.baseUrl.required, true);
  assert.ok(kinds.has(comm.presentCall({ baseUrl: connect.url, sessionId: 'conv-1' }).kind));
  pass('通信入口工具参数保持不变，注册 connect-ea2a-outbound skill');

  before = connectRequests.length;
  await assert.rejects(comm.execute({ sessionId: 'conv-1', text: 'x' }, exec), /needs a non-empty baseUrl/);
  assert.equal(connectRequests.length, before);
  await assert.rejects(comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'x' }, {}), /calling DSH session/);
  assert.equal(connectRequests.length, before);
  pass('connect_comm 每次必传 baseUrl；没有调用会话时拒绝发送');

  const images = [{ name: 'a.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AA==' }];
  before = connectRequests.length;
  result = await comm.execute({
    baseUrl: connect.url,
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
  pass('connect_comm 用 EA2A v1 信封 POST /api/ea2a/message，from 取当前 DSH 会话 ID 与标题');

  before = connectRequests.length;
  result = await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'duplicate check' }, exec);
  assert.equal(result.status, 200);
  assert.equal(result.duplicate, true);
  assert.equal(result.accepted, false);
  pass('connect_comm 返回 200 duplicate 时保留响应字段与 status');

  let rejected = null;
  try {
    await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'unauthorized check' }, exec);
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected && /Connect HTTP 401/.test(rejected.message), '401 应转成可读错误');
  assert.equal(rejected.message.includes(allowToken), false, '错误不带令牌');
  pass('connect_comm 把 401 变成错误且错误文本不含令牌');

  // 默认 comm 配置、没有标题时的回退。
  const commDefaultCtx = fakeCtx();
  contexts.push(commDefaultCtx);
  plugin.apply(commDefaultCtx, { mode: 'comm', commKeyEnv: 'VERIFY_COMM_KEY' });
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
  assert.deepEqual(sent.from, {
    instance: 'dsh',
    agent: 'dsh-unlisted-sender',
    name: 'dsh-unlisted-sender',
  });
  assert.deepEqual(Object.keys(sent).sort(), ['from', 'id', 't', 'text', 'to', 'version']);
  assert.equal(sent.id.includes('undefined'), false);
  pass('connect_comm 默认 instanceName=dsh；没有标题时 from.name 回退到会话 ID');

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
  assert.match(commSkill, /每次调用必须传 baseUrl/);
  assert.match(commSkill, /from\.agent 是当前 DSH 会话 ID/);
  assert.match(commSkill, /from\.name 是该会话的当前标题/);
  assert.match(commSkill, /from\.about 取 about 参数/);
  assert.match(commSkill, /发给本 DSH 时/);
  assert.match(commSkill, /EA2A Key 表/);
  assert.match(commSkill, /200.*duplicate/);
  assert.match(commSkill, /Idempotency-Key/);
  assert.equal(/from\.instance \/ from\.agent \/ from\.name 由插件配置/.test(commSkill), false);
  assert.match(receiveSkill, /没有固定 inbox/);
  assert.match(receiveSkill, /to\.sessionId/);
  assert.match(receiveSkill, /EA2A Key 表/);
  assert.match(receiveSkill, /不是 commKeyEnv/);
  assert.match(receiveSkill, /403/);
  assert.match(receiveSkill, /404/);
  assert.match(receiveSkill, /409/);
  assert.match(receiveSkill, /202/);
  assert.match(receiveSkill, /200/);
  assert.match(comm.description, /calling DSH session/);
  assert.match(receiveCtx.skillList[0].description, /to\.sessionId/);
  pass('三个 skill 的关键事实与实现一致（baseUrl、from、任意会话、Key 表与状态码）');

  // 日志不含令牌。
  const allLogs = JSON.stringify([adminCtx.logs, receiveCtx.logs, useCtx.logs, commCtx.logs]);
  assert.equal(allLogs.includes(REMOTE_TOKEN), false);
  assert.equal(allLogs.includes(ADMIN_TOKEN), false);
  assert.equal(allLogs.includes(allowToken), false);
  assert.equal(allLogs.includes(crudToken), false);
  assert.equal(allLogs.includes('sha256:'), false);
  pass('管理、接收与工具日志不含令牌与摘要');

  // 旧配置和不再支持的配置明确报错。
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'use', baseUrl: connect.url, keyEnv: 'VERIFY_REMOTE_KEY' }),
    /baseUrl is no longer accepted/,
    '旧配置字段 baseUrl 必须被拒绝',
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'comm', commBaseUrl: connect.url, commKeyEnv: 'VERIFY_COMM_KEY' }),
    /commBaseUrl is no longer accepted/,
    '旧配置字段 commBaseUrl 必须被拒绝',
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'receive', sessionId: 'dsh-verify-inbox' }),
    /sessionId is no longer accepted/,
  );
  assert.throws(
    () => plugin.apply(fakeCtx(), { mode: 'receive', commKeyEnv: 'VERIFY_COMM_KEY' }),
    /commKeyEnv is not used by mode receive/,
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
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('0.3.0-rc.2'));
  assert.equal(readme.includes('0.2.1-rc.5'), false);
  assert.ok(readme.includes('CONNECT_ADMIN_KEY'));
  assert.ok(readme.includes('to.sessionId'));
  assert.ok(readme.includes('include:connect-admin'));
  const patchText = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.ok(patchText.includes('mode: \'admin\''));
  pass('package.json、README 与 cordis.patch.yml 的版本声明和四入口说明一致');
} finally {
  for (const ctx of [...contexts].reverse()) await disposeCtx(ctx);
  connect.server.closeAllConnections();
  await new Promise((resolve) => connect.server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

process.stdout.write('verify: ' + passed + ' groups passed\n');
