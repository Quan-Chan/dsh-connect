/**
 * DSH Connect 插件包：use 远程控制工具、comm EA2A 出站工具、receive EA2A 接收服务与 admin Key 管理。
 *
 * 入口由 cordis.patch.yml 的四行插入，config.mode 选择：
 *   use     connect_control / connect_sessions：Connect remote-control
 *   comm    connect_comm：向任意 EA2A 终点发一条 Agent 消息
 *   receive DSH 接收入口：POST /api/ea2a/message，按信封 to.sessionId 投给指定 DSH 会话
 *   admin   本机 EA2A Key 管理页与 API
 *
 * 每次工具调用必须传 baseUrl，由它指定该次请求的根地址。远程控制与出站通信使用各自的环境变量
 * 密钥（keyEnv / commKeyEnv）；接收入口使用持久化 EA2A Key 表（keyFile）；管理入口使用独立的
 * adminKeyEnv。令牌不写日志与错误。
 * 接收入口 /api/ea2a/message 是 DSH 侧的路径，不是 Connect 的接口。Connect 对目标表的 baseUrl
 * 原样 POST，不追加路径，所以目标表里要写完整 URL。
 */

import { randomBytes } from 'node:crypto';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveKeyFile } from './lib/ea2a-keys.js';
import { applyAdmin } from './lib/admin.js';
import { applyReceive } from './lib/receive.js';

export const name = 'connect';
export const inject = ['tools', 'skills'];

const DEFAULT_KEY_ENV = 'CONNECT_REMOTE_KEY';
const DEFAULT_COMM_KEY_ENV = 'CONNECT_COMM_KEY';
const DEFAULT_ADMIN_KEY_ENV = 'CONNECT_ADMIN_KEY';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RECEIVE_HOST = '127.0.0.1';
const DEFAULT_RECEIVE_PORT = 3421;
const DEFAULT_ADMIN_PORT = 3422;
const DEFAULT_BODY_BYTES = 1048576;
const MODES = ['use', 'comm', 'receive', 'admin'];
const EA2A_RECEIVE_PATH = '/api/ea2a/message';
const EA2A_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

/** 每个 mode 接受哪些配置键；其他键报错，避免旧配置静默失效。 */
const MODE_FIELDS = {
  use: ['keyEnv', 'timeoutMs'],
  comm: ['commKeyEnv', 'instanceName', 'timeoutMs'],
  receive: ['listenHost', 'listenPort', 'maxBodyBytes', 'keyFile'],
  admin: ['adminKeyEnv', 'listenHost', 'listenPort', 'maxBodyBytes', 'keyFile'],
};

/** 配置收窄：缺项用默认值，给了但形状不对的值原样报出来。 */
function configOf(config) {
  const value = (config && typeof config === 'object') ? config : {};
  const mode = String(value.mode === undefined ? 'use' : value.mode).trim();
  if (MODES.indexOf(mode) < 0) {
    throw new Error('connect config.mode must be one of ' + MODES.join(', ') + ', got ' + JSON.stringify(value.mode));
  }
  for (const key of Object.keys(value)) {
    if (key === 'mode' || MODE_FIELDS[mode].indexOf(key) >= 0) continue;
    if (key === 'baseUrl' || key === 'commBaseUrl') {
      throw new Error('connect config.' + key + ' is no longer accepted; pass baseUrl on each tool call');
    }
    if (mode === 'receive') {
      if (key === 'sessionId') {
        throw new Error('connect config.sessionId is no longer accepted; EA2A routes by the envelope to.sessionId');
      }
      if (key === 'provider' || key === 'model' || key === 'cwd') {
        throw new Error('connect config.' + key + ' is no longer accepted; mode receive does not create sessions');
      }
      if (key === 'commKeyEnv') {
        throw new Error('connect config.commKeyEnv is not used by mode receive; '
          + 'incoming requests authenticate with the EA2A key table (keyFile)');
      }
    }
    if (mode === 'comm' && (key === 'agentId' || key === 'agentName')) {
      throw new Error('connect config.' + key + ' is no longer accepted; '
        + 'connect_comm derives from.agent and from.name from the calling DSH session');
    }
    throw new Error('connect config.' + key + ' is not supported in mode ' + mode);
  }
  const envNameOf = (raw, fallback, field) => {
    const envName = String(raw === undefined ? fallback : raw).trim();
    if (!envName) {
      throw new Error('connect config.' + field + ' must be a non-empty string, got ' + JSON.stringify(raw));
    }
    return envName;
  };
  const timeout = Number(value.timeoutMs);
  const cfg = {
    mode,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  };
  if (mode === 'use') {
    cfg.keyEnv = envNameOf(value.keyEnv, DEFAULT_KEY_ENV, 'keyEnv');
  }
  if (mode === 'comm') {
    cfg.commKeyEnv = envNameOf(value.commKeyEnv, DEFAULT_COMM_KEY_ENV, 'commKeyEnv');
    cfg.instanceName = value.instanceName === undefined ? 'dsh' : String(value.instanceName).trim() || 'dsh';
  }
  if (mode === 'receive' || mode === 'admin') {
    cfg.listenHost = String(value.listenHost === undefined ? DEFAULT_RECEIVE_HOST : value.listenHost).trim();
    if (!cfg.listenHost) {
      throw new Error('connect config.listenHost must be a non-empty string, got ' + JSON.stringify(value.listenHost));
    }
    const port = Number(value.listenPort);
    const fallbackPort = mode === 'admin' ? DEFAULT_ADMIN_PORT : DEFAULT_RECEIVE_PORT;
    cfg.listenPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : fallbackPort;
    const bodyBytes = Number(value.maxBodyBytes);
    cfg.maxBodyBytes = Number.isInteger(bodyBytes) && bodyBytes > 0 ? bodyBytes : DEFAULT_BODY_BYTES;
    if (value.keyFile !== undefined && (typeof value.keyFile !== 'string' || !value.keyFile.trim())) {
      throw new Error('connect config.keyFile must be a non-empty string, got ' + JSON.stringify(value.keyFile));
    }
    cfg.keyFile = resolveKeyFile(value.keyFile);
    if (mode === 'admin') {
      cfg.adminKeyEnv = envNameOf(value.adminKeyEnv, DEFAULT_ADMIN_KEY_ENV, 'adminKeyEnv');
    }
  }
  return cfg;
}

/** 一次工具调用指定的根地址：每次必填、逐次校验，不用配置里的固定地址。 */
function baseUrlOf(raw, tool) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) throw new Error(tool + ' needs a non-empty baseUrl, for example http://127.0.0.1:3399');
  if (!/^https?:\/\//i.test(text)) {
    throw new Error(tool + ' baseUrl must be an http(s) URL, got ' + JSON.stringify(raw));
  }
  return text.replace(/\/+$/, '');
}

const CONNECT_CONTROL_SKILL = {
  name: 'connect-remote-control',
  description: 'Connect remote control: list a Connect instance\'s sessions and send messages, run session commands or stop a reply through connect_sessions and connect_control.',
  whenToUse: '当用户要求查看、操作或联系另一个 Connect 实例的会话时使用。每次调用先传该实例的 baseUrl。',
  source: 'bundled',
  content: [
    '# Connect remote control',
    '',
    'connect_sessions 与 connect_control 调用某一个 Connect 实例的 remote-control HTTP 接口。',
    '没有配置固定的目标地址：每次调用都必须传 baseUrl，它是那一个 Connect 实例的根地址，',
    '包含协议、主机与端口，不带 /api/... 路径，例如 http://127.0.0.1:3399。地址从当前任务或用户提供的信息里取；',
    '不要从一次调用沿用地址到另一个实例。',
    '',
    '1. 先列出会话：connect_sessions({ baseUrl })。返回 sessions 数组，每项含 sessionId、title、',
    '   workspace、mode、permission、busy。从结果里取要操作的 sessionId。',
    '2. 再操作一个会话：connect_control({ baseUrl, action, sessionId, ... })：',
    '   - action: "message"，参数 text：把一段用户消息发给该会话，会话空闲时开启一轮。',
    '   - action: "command"，参数 command 与可选 args 对象：执行该 Connect 实例支持的会话命令。',
    '     command 必须来自该实例的会话命令清单（例如 interrupt、compact），不要猜标识；args 按该命令声明的参数填写。',
    '   - action: "stop"：停止该会话当前回复；sessionId 必填，不需要别的字段。',
    '',
    '示例：connect_control({ baseUrl: "http://127.0.0.1:3399", action: "message", sessionId: "conv-...", text: "请继续" })',
    '',
    '鉴权由插件读取它配置的 keyEnv 环境变量（远程控制 Key，需有 conversation 权限）完成，参数里不要传密钥。',
    '工具原样返回 Connect 的 JSON 回执。非 2xx 会抛错，错误以 "Connect HTTP <status> on ..." 开头；',
    '先读错误再决定是否重试。202 表示请求已被受理，不表示回复已经完成；超时后不要盲目重发 message 或 command。',
  ].join('\n'),
};

const CONNECT_COMM_SKILL = {
  name: 'connect-ea2a-outbound',
  description: 'EA2A outbound: send one Agent message to any EA2A v1 endpoint with connect_comm; baseUrl is required on each call. The source is the calling DSH session.',
  whenToUse: '当需要向 Connect 实例、本 DSH 接收入口或其他 EA2A 软件的指定会话投递 Agent 消息时使用。',
  source: 'bundled',
  content: [
    '# EA2A outbound messages',
    '',
    'connect_comm 向任意 EA2A v1 接收端点发送一条 Agent 消息：可以是 Connect remote-comm、',
    '本 DSH 的接收入口或别的软件。',
    '没有固定目标地址：每次调用必须传 baseUrl，它是接收端的根地址（包含协议、主机与端口，不带 /api/... 路径），',
    '工具请求 {baseUrl}/api/ea2a/message。Connect remote-comm 的根地址例如 http://127.0.0.1:3400；',
    '本 DSH 接收入口的根地址例如 http://127.0.0.1:3421。',
    '',
    '调用：connect_comm({ baseUrl, sessionId, text, images, about, replyTo, id })',
    '- sessionId：目标端会话标识，写入 to.sessionId。',
    '- text 与 images 至少一项非空。text 最长 65536 字符；images 是 { name?, mime, dataUrl } 数组，',
    '  dataUrl 用 data:<mime>;base64,<数据> 形式；图片上限由接收端校验。',
    '- about：可选的自述，写入 from.about；replyTo：可选，被回复的先前消息 id。',
    '- id：可选的信封标识。省略时工具每次生成新 id。同一条消息结果未知而重试时，传同一个 id；',
    '  接收端按 Key、from.instance、from.agent、to.sessionId 与 id 去重，重复回 200 与 duplicate:true，不再投递。',
    '',
    'from 自动取当前调用会话：from.instance 是插件配置 instanceName，from.agent 是当前 DSH 会话 ID，',
    'from.name 是该会话的当前标题（取不到时为会话 ID），from.about 取 about 参数。to 只有 { sessionId }。',
    '必须在 DSH Agent 的调用上下文里使用；拿不到调用会话时工具会拒绝发送。',
    '鉴权用插件配置的 commKeyEnv 环境变量里的 EA2A Key，参数里不要传密钥。',
    '发给别的软件时，接收端要接受这个 Key 且允许目标会话。',
    '发给本 DSH 时，commKeyEnv 的令牌必须是本 DSH EA2A Key 表内已启用且范围允许该会话的 Key；',
    '仍然走同一个 HTTP 接口，不做本地绕过。',
    '请求头带 Idempotency-Key: <id>。',
    '回执合并接收端响应与 HTTP status，含 ok、id、sessionId、accepted、duplicate 等字段；202 表示已受理，',
    '200 duplicate 表示此前已投递。非 2xx 会抛以 "Connect HTTP <status> on POST /api/ea2a/message" 开头的错误；',
    '先读错误再决定是否重试，超时后不要盲目重发同一条消息。',
  ].join('\n'),
};

const CONNECT_RECEIVE_SKILL = {
  name: 'connect-ea2a-inbox',
  description: 'EA2A inbound on DSH: POST /api/ea2a/message accepts EA2A v1 envelopes for any existing DSH session through to.sessionId, authenticated by the DSH EA2A key table.',
  whenToUse: '当用户要让别的软件或另一个 DSH 会话向本 DSH 的某个会话投递 EA2A 消息、排查连接目标地址或 EA2A Key 时使用。',
  source: 'bundled',
  content: [
    '# Receiving EA2A messages (DSH side)',
    '',
    'mode: receive 在 DSH 进程里起一个 HTTP 服务，不需要 Agent 调用工具：',
    '  GET  /api/health          回 { ok, service: "connect-receive", sessionId: null, routing: "to.sessionId" }',
    '  POST /api/ea2a/message    校验 EA2A v1 信封并投给 to.sessionId 指定的 DSH 会话',
    '默认监听 127.0.0.1:3421。没有固定 inbox：to.sessionId 指向哪个已存在的 DSH 会话，消息就投到哪里。',
    '',
    'to.sessionId 必须是 1–128 字符的 [A-Za-z0-9._-]，不能是 "." 或 ".."。已有活 Agent 直接使用；',
    '已持久化但离线的会话按 DSH 的普通会话恢复策略恢复；不创建新会话；不存在回 404。',
    '投递是一条 user 角色消息并唤醒该会话，正文以 [外部 Agent <来源标注>] 开头；',
    'text 与 images 至少一项非空，images 会转成 DSH 图像附件（attachments 支持的图片类型，',
    '最多 10 条、单条 2 MiB、合计 8 MiB）。',
    '',
    '鉴权：Authorization: Bearer <EA2A Key>。Key 来自同包 EA2A Key 表，不是 commKeyEnv。',
    'admin 入口的本地管理页默认是 http://127.0.0.1:3422/，用来创建、改名、调整会话范围、启停和删除 Key；',
    '令牌只在创建时显示一次，文件只存摘要。Key 停用或不允许目标会话回 403；令牌不对回 401；',
    '会话范围判定在检查会话是否存在之前。',
    '',
    'Connect 发送方：在 Connect 的 data/remote-comm/targets.json 加目标，baseUrl 写完整 URL',
    'http://127.0.0.1:3421/api/ea2a/message（Connect 原样 POST，不追加路径），keyEnv 或 keyFile 提供上面的 Key',
    '（keyEnv 是 Connect 进程里的环境变量名，其值是上面的 EA2A Key 令牌）；',
    '也可以从 Connect 的 remote-send 或别的 EA2A 发送端发送，to 写 { sessionId: "<DSH 会话 ID>" }。',
    'DSH 自己发送：用 connect_comm，baseUrl 填 DSH 接收入口的根地址（如 http://127.0.0.1:3421），',
    'sessionId 填目标 DSH 会话 ID；commKeyEnv 里的令牌必须是本 DSH Key 表内启用且允许目标会话的 Key。',
    '',
    '信封：{ version: 1, id, from?, to: { sessionId }, text, images?, replyTo?, t? }。',
    'version 只接受 1；id 为 1–200 字符 [A-Za-z0-9._:-]；from 只接受 instance、agent、name、about；',
    'to 只接受 sessionId；未知字段与 from.address 回 400；text 最长 65536 字符；from 字段长度上限为',
    'instance 128、agent 128、name 200、about 300；replyTo 最长 200。from 可省略；没有 agent 时来源标为未知外部 Agent。',
    'Idempotency-Key 可省略，给了必须等于 id。去重键由 Key id、from.instance、from.agent、to.sessionId 与 id 组成；',
    '同一键重复回 200 { ok: true, accepted: false, duplicate: true, id } 且不再次注入；',
    '首次成功回 202 { ok: true, accepted: true, id, sessionId }。去重表在内存中，最多 1000 条，进程重启清空；',
    '首投失败不记入去重。',
    '状态码：401 无效或缺失令牌；403 Key 停用或超出会话范围；404 会话不存在；409 会话忙或另一个写者持有；',
    '400 信封、媒体类型或幂等头不合规；413 请求体过大；415 非 JSON；405 方法不允许。',
    '错误正文为 { ok: false, code, error }。',
  ].join('\n'),
};

/** 每个入口附一份自己的 skill：说明如何调用该入口的工具或接收入口。 */
function registerSkill(ctx, skill) {
  ctx.effect(() => ctx.skills.register(skill));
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
      const reason = data && data.error ? String(data.error) : String(text || '').slice(0, 300);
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
    description: 'Run one session operation on a Connect instance through its remote control interface. baseUrl is the root URL of that Connect instance for this call, for example http://127.0.0.1:3399; there is no configured target. Use connect_sessions with the same baseUrl to obtain a sessionId. action=message sends text to a session (POST /api/sessions/:id/messages); action=command runs a session command (POST /api/sessions/:id/commands); action=stop stops the current reply (POST /api/sessions/:id/stop). message needs text; command needs command and accepts an optional args object; stop takes no extra fields. Requires a remote control key with the conversation permission.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the Connect instance this call targets, for example http://127.0.0.1:3399. Pass it on every call; there is no configured fallback.',
      },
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
      const baseUrl = baseUrlOf(args.baseUrl, 'connect_control');
      const action = args.action === undefined ? '' : String(args.action).trim();
      const sessionId = args.sessionId === undefined ? '' : String(args.sessionId).trim();
      if (!sessionId) throw new Error('connect_control needs a non-empty sessionId');
      const path = '/api/sessions/' + encodeURIComponent(sessionId);
      const signal = exec && exec.signal;
      if (action === 'message') {
        const text = args.text === undefined ? '' : String(args.text);
        if (!text.trim()) throw new Error('connect_control action=message needs non-empty text');
        const res = await request(baseUrl, cfg, 'POST', path + '/messages', { text }, signal, cfg.keyEnv);
        return res.data;
      }
      if (action === 'command') {
        const command = args.command === undefined ? '' : String(args.command).trim();
        if (!command) throw new Error('connect_control action=command needs a non-empty command');
        const body = { command };
        if (args.args !== undefined && args.args !== null) body.args = argsOf(args.args);
        const res = await request(baseUrl, cfg, 'POST', path + '/commands', body, signal, cfg.keyEnv);
        return res.data;
      }
      if (action === 'stop') {
        const res = await request(baseUrl, cfg, 'POST', path + '/stop', {}, signal, cfg.keyEnv);
        return res.data;
      }
      throw new Error('connect_control action must be message, command or stop, got ' + JSON.stringify(args.action));
    },
    presentCall(args) {
      return {
        card: 'generic',
        kind: 'other',
        title: 'Connect: ' + String(args.action || 'session') + ' ' + String(args.sessionId || ''),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'connect_sessions',
    description: 'List the sessions of a Connect instance through its remote control interface: sessionId, title, workspace, mode, permission, busy. Pass baseUrl, the root URL of the Connect instance (for example http://127.0.0.1:3399), on every call; there is no configured target. Use it before addressing a session by id. Requires a remote control key with the conversation permission.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the Connect instance to list sessions from, for example http://127.0.0.1:3399. Pass it on every call.',
      },
    },
    output: outputOf(),
    execute(args, exec) {
      const baseUrl = baseUrlOf(args.baseUrl, 'connect_sessions');
      return request(baseUrl, cfg, 'GET', '/api/sessions', undefined, exec && exec.signal, cfg.keyEnv).then((res) => res.data);
    },
    presentCall() {
      return { card: 'generic', kind: 'read', title: 'List Connect sessions' };
    },
  }));
}

/** 通信入口：EA2A Key 授权，按 EA2A v1 信封发往任意终点。 */
function applyComm(ctx, cfg) {
  ctx.tools.register(defineTool({
    name: 'connect_comm',
    description: 'Send one EA2A v1 Agent message from the calling DSH session to any EA2A endpoint: a Connect instance, the DSH receive endpoint, or another software. Pass baseUrl, the root URL of the receiving endpoint (for example http://127.0.0.1:3400 for Connect remote-comm, or http://127.0.0.1:3421 for the DSH receive endpoint), on every call; the tool posts to {baseUrl}/api/ea2a/message and there is no configured fallback. sessionId names the receiving session. text and images are the content (at least one is required); about is your optional self description; replyTo is an optional earlier message id; id is optional and lets a retry reuse the same envelope id. The request carries Authorization: Bearer <the EA2A key in commKeyEnv> and Idempotency-Key equal to the envelope id. from.agent and from.name are the calling DSH session id and title; from.instance is configured.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the receiving EA2A endpoint for this call, for example http://127.0.0.1:3400 (Connect remote-comm) or http://127.0.0.1:3421 (DSH receive). The tool posts to {baseUrl}/api/ea2a/message; there is no configured fallback.',
      },
      sessionId: {
        type: 'string',
        required: true,
        description: 'Receiving session id on the target endpoint, written to to.sessionId',
      },
      text: {
        type: 'string',
        description: 'Message text; required when no images are given',
      },
      images: {
        type: 'json',
        description: 'Optional image list, each {name?, mime, dataUrl}; the receiver validates count, size and mime',
      },
      about: {
        type: 'string',
        description: 'Optional one-line self description written to from.about',
      },
      replyTo: {
        type: 'string',
        description: 'Optional id of an earlier message this replies to',
      },
      id: {
        type: 'string',
        description: 'Optional envelope id for an idempotent retry. Omit it normally; the tool then generates a fresh id. Reuse the same id only when retrying the same message.',
      },
    },
    output: outputOf(),
    async execute(args, exec) {
      const baseUrl = baseUrlOf(args.baseUrl, 'connect_comm');
      const agent = exec && exec.agent;
      const session = agent && agent.session;
      const fromSessionId = session && session.id ? String(session.id) : (agent && agent.id ? String(agent.id) : '');
      if (!fromSessionId) {
        throw new Error('connect_comm needs the calling DSH session; use it from a DSH Agent turn'
          + ' (the execution context carries no agent/session id)');
      }
      const givenId = args.id === undefined || args.id === null ? '' : String(args.id).trim();
      if (givenId && !EA2A_ID_RE.test(givenId)) {
        throw new Error('connect_comm id must be 1-200 characters of [A-Za-z0-9._:-], got ' + JSON.stringify(args.id));
      }
      const id = givenId || envelopeIdOf();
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
      let title = '';
      const query = ctx.get('sessionQuery');
      if (query && typeof query.readTitle === 'function') {
        try {
          const snapshot = await query.readTitle(fromSessionId);
          title = snapshot && typeof snapshot.title === 'string' ? snapshot.title.trim() : '';
        } catch (error) {
          if (ctx.logger && typeof ctx.logger.warn === 'function') {
            ctx.logger.warn('connect_comm could not read the calling session title: '
              + String((error && error.message) || error));
          }
        }
      }
      const from = { instance: cfg.instanceName, agent: fromSessionId, name: title || fromSessionId };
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
      return request(baseUrl, cfg, 'POST', EA2A_RECEIVE_PATH, body, exec && exec.signal, cfg.commKeyEnv, {
        'idempotency-key': id,
      }).then((res) => Object.assign({ ok: true, id }, res.data || {}, { status: res.status }));
    },
    presentCall(args) {
      return { card: 'generic', kind: 'other', title: 'EA2A message to ' + String(args.sessionId || '') };
    },
  }));
}

export function apply(ctx, config) {
  const cfg = configOf(config);
  if (cfg.mode === 'comm') { registerSkill(ctx, CONNECT_COMM_SKILL); applyComm(ctx, cfg); return; }
  if (cfg.mode === 'receive') { registerSkill(ctx, CONNECT_RECEIVE_SKILL); applyReceive(ctx, cfg); return; }
  if (cfg.mode === 'admin') { applyAdmin(ctx, cfg); return; }
  registerSkill(ctx, CONNECT_CONTROL_SKILL);
  applyUse(ctx, cfg);
}
