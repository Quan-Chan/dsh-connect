/**
 * dsh-connect 的最小验证：本地假 HTTP 服务、假 DSH 上下文，不启动真实 DSH 或 Connect。
 * 运行：node verify/verify.mjs
 */
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { registerHooks } from 'node:module';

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
const COMM_TOKEN = 'ck_verify_comm_token';
process.env.VERIFY_REMOTE_KEY = REMOTE_TOKEN;
process.env.VERIFY_COMM_KEY = COMM_TOKEN;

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

async function waitFor(predicate, timeoutMs = 3000) {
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
  return { status: res.status, headers: res.headers, body };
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

try {
  assert.equal(plugin.name, 'connect');
  assert.deepEqual(plugin.inject, ['tools', 'skills']);

  const useCtx = fakeCtx();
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

  const commCtx = fakeCtx();
  plugin.apply(commCtx, {
    mode: 'comm',
    commKeyEnv: 'VERIFY_COMM_KEY',
    instanceName: 'dsh-verify',
    agentId: 'agent-7',
    agentName: 'Verify Agent',
  });
  assert.deepEqual([...commCtx.toolMap.keys()], ['connect_comm']);
  assert.equal(commCtx.skillList.length, 1);
  assert.equal(commCtx.skillList[0].name, 'connect-ea2a-outbound');
  assert.match(commCtx.skillList[0].content, /connect_comm\(\{ baseUrl, sessionId/);
  assert.match(commCtx.skillList[0].content, /api\/ea2a\/message/);
  pass('通信入口注册 connect-ea2a-outbound skill，讲清 connect_comm 与幂等 id');
  const comm = commCtx.toolMap.get('connect_comm');
  const images = [{ name: 'a.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AA==' }];

  before = connectRequests.length;
  result = await comm.execute({
    baseUrl: connect.url,
    sessionId: 'conv-1',
    text: 'hello Connect',
    about: 'runs verification',
    replyTo: 'msg-previous',
    images,
  }, {});
  got = connectRequests[before];
  let sent = JSON.parse(got.rawBody);
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/api/ea2a/message');
  assert.equal(got.headers.authorization, 'Bearer ' + COMM_TOKEN);
  assert.equal(got.headers['content-type'], 'application/json');
  assert.equal(got.headers['idempotency-key'], sent.id);
  assert.match(sent.id, /^msg-[A-Za-z0-9._:-]{1,196}$/);
  assert.equal(sent.version, 1);
  assert.deepEqual(sent.from, {
    instance: 'dsh-verify',
    agent: 'agent-7',
    name: 'Verify Agent',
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
  pass('connect_comm 用 EA2A v1 信封 POST /api/ea2a/message，Bearer、字段与 Idempotency-Key 一致');

  before = connectRequests.length;
  result = await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'duplicate check' }, {});
  assert.equal(result.status, 200);
  assert.equal(result.duplicate, true);
  assert.equal(result.accepted, false);
  pass('connect_comm 返回 200 duplicate 时保留响应字段与 status');

  let rejected = null;
  try {
    await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'unauthorized check' }, {});
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected && /Connect HTTP 401/.test(rejected.message), '401 应转成可读错误');
  assert.equal(rejected.message.includes(COMM_TOKEN), false, '错误不带令牌');
  pass('connect_comm 把 401 变成错误且错误文本不含令牌');

  const commDefaultCtx = fakeCtx();
  plugin.apply(commDefaultCtx, { mode: 'comm', commKeyEnv: 'VERIFY_COMM_KEY' });
  before = connectRequests.length;
  await commDefaultCtx.toolMap.get('connect_comm').execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'minimal envelope' }, {});
  got = connectRequests[before];
  sent = JSON.parse(got.rawBody);
  assert.deepEqual(sent.from, { instance: 'dsh' });
  assert.deepEqual(Object.keys(sent).sort(), ['from', 'id', 't', 'text', 'to', 'version']);
  assert.equal(sent.id.includes('undefined'), false);
  pass('connect_comm 默认只写 from.instance，省略可选字段');

  before = connectRequests.length;
  result = await comm.execute({ baseUrl: connect.url, sessionId: 'conv-1', text: 'idempotent retry', id: 'msg-retry-0001' }, {});
  got = connectRequests[before];
  sent = JSON.parse(got.rawBody);
  assert.equal(sent.id, 'msg-retry-0001');
  assert.equal(got.headers['idempotency-key'], 'msg-retry-0001');
  pass('connect_comm 可复用调用方给出的 id，Idempotency-Key 与信封 id 一致');

  const followups = [];
  const receiveCtx = fakeCtx();
  receiveCtx.services.set('agents', {
    get(sessionId) {
      if (sessionId !== 'dsh-verify-inbox') return undefined;
      return {
        async followup(message) { followups.push(message); },
      };
    },
  });
  plugin.apply(receiveCtx, {
    mode: 'receive',
    listenHost: '127.0.0.1',
    listenPort: 0,
    commKeyEnv: 'VERIFY_COMM_KEY',
    sessionId: 'dsh-verify-inbox',
  });
  assert.equal(receiveCtx.skillList.length, 1);
  assert.equal(receiveCtx.skillList[0].name, 'connect-ea2a-inbox');
  assert.match(receiveCtx.skillList[0].content, /targets\.json/);
  assert.match(receiveCtx.skillList[0].content, /\/api\/ea2a\/message/);
  pass('接收入口注册 connect-ea2a-inbox skill，讲清 Connect 目标表与 DSH 侧路径');
  const listening = await waitFor(() => receiveCtx.logs.find((line) => line.startsWith('connect receive listening:')));
  const recvPort = Number(/port=(\d+)/.exec(listening)[1]);
  const recvBase = 'http://127.0.0.1:' + recvPort;
  const recvUrl = recvBase + '/api/ea2a/message';

  const health = await readJson(recvBase + '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.sessionId, 'dsh-verify-inbox');
  pass('接收入口 GET /api/health 返回服务与会话标识');

  async function postEnvelope(envelope, options = {}) {
    const headers = {
      authorization: 'Bearer ' + COMM_TOKEN,
      'content-type': 'application/json',
      'idempotency-key': envelope.id,
      ...(options.headers || {}),
    };
    return readJson(recvUrl, { method: options.method || 'POST', headers, body: JSON.stringify(envelope) });
  }

  const envelope = {
    version: 1,
    id: 'msg-verify-0001',
    from: { instance: 'connect-local', agent: 'conv-local-1', name: 'Local Agent', about: 'sends verification' },
    to: { sessionId: 'dsh-verify-inbox' },
    text: 'hello via EA2A',
    replyTo: 'msg-verify-0000',
    t: '2026-12-17T00:00:00.000Z',
  };

  let response = await postEnvelope(envelope);
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(response.body.ok, true);
  assert.equal(response.body.accepted, true);
  assert.equal(response.body.id, envelope.id);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].role, 'user');
  assert.deepEqual(followups[0].source, { kind: 'user' });
  assert.equal(typeof followups[0].id, 'string');
  assert.equal(followups[0].content[0].type, 'text');
  const injected = followups[0].content[0].text;
  assert.ok(injected.includes('hello via EA2A'));
  assert.ok(injected.includes('connect-local/conv-local-1'));
  assert.ok(injected.includes('Local Agent'));
  assert.ok(injected.includes('sends verification'));
  pass('接收入口校验 EA2A 信封并以 user 角色注入配置的 DSH 会话');

  response = await postEnvelope({ ...envelope, text: 'different text under the same id' });
  assert.equal(response.status, 200);
  assert.equal(response.body.duplicate, true);
  assert.equal(response.body.accepted, false);
  assert.equal(followups.length, 1);
  pass('接收入口按 id 幂等：重复请求回 200 duplicate 且不再次注入');

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0002' }, { headers: { 'idempotency-key': 'other-id' } });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'idempotency_mismatch');

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0003' }, { headers: { authorization: 'Bearer wrong-token' } });
  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'unauthorized');

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0004', version: 2 });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'invalid_envelope');
  assert.match(response.body.error, /version must be 1/);

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0005', to: { sessionId: 'another-session' } });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /to\.sessionId must equal/);

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0006', text: '   ' });
  assert.equal(response.status, 400);

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0007', extra: true });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /unknown field: extra/);

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0008', from: { ...envelope.from, address: '127.0.0.1' } });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /from\.address/);

  response = await postEnvelope({ ...envelope, id: 'msg-verify-0009' }, { headers: { 'content-type': 'application/jsonp' } });
  assert.equal(response.status, 415);
  assert.equal(response.body.code, 'unsupported_media_type');

  response = await readJson(recvUrl, { method: 'GET', headers: { authorization: 'Bearer ' + COMM_TOKEN } });
  assert.equal(response.status, 405);

  response = await readJson(recvBase + '/api/not-a-route');
  assert.equal(response.status, 404);

  response = await readJson(recvUrl, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + COMM_TOKEN, 'content-type': 'application/json' },
    body: 'not json',
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'invalid_json');

  assert.equal(followups.length, 1, '被拒的请求不能注入');
  pass('接收入口拒绝坏 Bearer、坏版本、错 to、未知字段、from.address、坏媒体类型与坏 JSON');

  response = await postEnvelope({ version: 1, id: 'msg-verify-0010', to: { sessionId: 'dsh-verify-inbox' }, text: 'anonymous' });
  assert.equal(response.status, 202);
  assert.equal(followups.length, 2);
  assert.ok(followups[1].content[0].text.includes('未知的外部 Agent'));
  pass('接收入口接受省略 from 的合法信封并标注未知外部 Agent');

  assert.equal(JSON.stringify(receiveCtx.logs).includes(COMM_TOKEN), false, '接收入口日志不含令牌');
  assert.equal(JSON.stringify(useCtx.logs).includes(REMOTE_TOKEN), false);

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

  for (const dispose of receiveCtx.effects) {
    if (typeof dispose === 'function') dispose();
  }
} finally {
  connect.server.closeAllConnections();
  await new Promise((resolve) => connect.server.close(resolve));
}

process.stdout.write('verify: ' + passed + ' groups passed\n');
