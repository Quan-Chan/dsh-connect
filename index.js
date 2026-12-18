/**
 * DSH Connect 插件包：use 远程控制工具、comm EA2A 出站工具、receive EA2A 接收服务与 admin Key 管理。
 *
 * 入口由 cordis.patch.yml 的四行插入，config.mode 选择：
 *   use     connect_control / connect_sessions / connect_action / connect_actions / connect_meta：Connect remote-control
 *   comm    connect_comm：向任意 EA2A 终点发一条 Agent 消息
 *   receive DSH 接收入口：POST /api/ea2a/message，按信封 to.sessionId 投给指定 DSH 会话
 *   admin   本机 EA2A Key 管理页与 API
 *
 * 每次工具调用必须传 baseUrl，由它指定该次请求的根地址。远程控制使用 keyEnv 指向的远程控制
 * Key；connect_comm 的 EA2A Key 由每次调用的 apiKey 可选传入，省略时不带 Authorization；
 * 接收入口使用持久化 EA2A Key 表（keyFile），当前没有启用 Key 时免鉴权；管理入口使用独立的
 * adminKeyEnv。令牌不写日志与错误。远程控制使用 GET /api/meta 取会话、POST /api/action 执行
 * 动作，动作目录由 GET /api/actions 提供。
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
  comm: ['instanceName', 'timeoutMs'],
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
  description: 'Connect remote control: read a Connect instance\'s permission-filtered meta and action catalog, list conversations, send messages, run session commands or stop a reply, and run other permitted actions with connect_sessions, connect_control, connect_action, connect_actions and connect_meta.',
  whenToUse: '当用户要求查看、操作或联系另一个 Connect 实例的会话时使用。每次调用先传该实例的 baseUrl。',
  source: 'bundled',
  content: [
    '# Connect remote control',
    '',
    'connect_sessions、connect_control、connect_action、connect_actions 与 connect_meta 调用某一个 Connect 实例的 remote-control HTTP 接口。',
    '没有配置固定的目标地址：每次调用都必须传 baseUrl，它是那一个 Connect 实例的根地址，',
    '包含协议、主机与端口，不带 /api/... 路径，例如 http://127.0.0.1:3399。地址从当前任务或用户提供的信息里取；',
    '不要从一次调用沿用地址到另一个实例。',
    '',
    '1. 先列出会话：connect_sessions({ baseUrl })。请求 GET {baseUrl}/api/meta，把 conversations 整理为 { ok: true, sessions }，',
    '   每项含 sessionId、title、workspace、mode、permission、busy。从结果里取要操作的 sessionId。',
    '   需要原始 meta 时用 connect_meta({ baseUrl })：请求 GET {baseUrl}/api/meta，原样返回 Connect 按当前 Key 权限裁剪的 meta；',
    '   字段裁剪由 Connect 判定，本工具不补字段、不判断权限。',
    '2. 常用会话操作：connect_control({ baseUrl, action, sessionId, ... })，内部请求 POST {baseUrl}/api/action：',
    '   - action: "message"，参数 text：正文 { action: "send-message", conversationId: sessionId, text }。',
    '   - action: "command"，参数 command 与可选 args 对象：正文 { action: "session-command-run", sessionId, command, args }。',
    '     command 必须来自该实例的会话命令清单（例如 interrupt、compact），不要猜标识；args 按该命令声明的参数填写。',
    '   - action: "stop"：正文 { action: "interrupt", conversationId: sessionId }，停止该会话当前回复；不需要别的字段。',
    '',
    '3. 动作发现：先调用 connect_actions({ baseUrl })。请求 GET {baseUrl}/api/actions，原样返回 Connect 的动作目录；',
    '   可调用动作与各动作的字段以该目录为准。connect_actions 与 connect_meta 不缓存、不硬编码、不裁剪远端结果。',
    '4. 其他动作：connect_action({ baseUrl, action, fields? })。fields 是对象，与 action 一起作为 POST {baseUrl}/api/action 的正文；',
    '   fields 不能含 action。action 与 fields 的字段以 connect_actions 的目录为准，不要猜动作名。',
    '   本工具不维护本地动作白名单，权限由 Connect 按该远程控制 Key 判定。',
    '',
    '示例：connect_control({ baseUrl: "http://127.0.0.1:3399", action: "message", sessionId: "conv-...", text: "请继续" })',
    '示例：connect_actions({ baseUrl: "http://127.0.0.1:3399" })',
    '示例：connect_action({ baseUrl: "http://127.0.0.1:3399", action: "<来自 /api/actions 的动作名>", fields: { ... } })',
    '',
    '鉴权由插件读取它配置的 keyEnv 环境变量（远程控制 Key，需有对应动作的权限）完成，参数里不要传密钥。',
    '工具原样返回 Connect 的 JSON 动作结果。非 2xx 会抛错，错误以 "Connect HTTP <status> on ..." 开头；',
    '先读错误再决定是否重试。动作 HTTP 200 也可能在正文里给 ok: false 与 error，这是 Connect 的业务拒绝，按正文处理。',
    '2xx 表示请求已被受理，不表示回复已经完成；超时后不要盲目重发 message 或 command。',
  ].join('\n'),
};

const CONNECT_COMM_SKILL = {
  name: 'connect-ea2a-outbound',
  description: 'EA2A outbound: send one Agent message to any EA2A v1 endpoint with connect_comm; baseUrl is required and apiKey is an optional per-call secret. The source is the calling DSH session.',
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
    '调用：connect_comm({ baseUrl, apiKey, sessionId, text, images, about, replyTo, id })',
    '- baseUrl：接收端根地址，每次调用必填；工具请求 {baseUrl}/api/ea2a/message。',
    '- apiKey：可选的 EA2A API Key，按本次调用给出。非空时请求头带 Authorization: Bearer <apiKey>；省略或空字符串时',
    '  不带 Authorization 头。接收端有启用 Key 时必须给有效且启用的 Key；接收端没有启用 Key 时免鉴权，可以省略。',
    '  apiKey 是秘密：不要复述，不要写进 id、about、replyTo，也不要记入日志。',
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
    '鉴权只用本次调用的 apiKey，不读环境变量，也没有配置字段。',
    '发给别的软件时，接收端要接受这个 Key 且允许目标会话。',
    '发给本 DSH 时，apiKey 必须是本 DSH EA2A Key 表内已启用且范围允许该会话的 Key；',
    '本 DSH 当前没有启用的 Key 时可以省略 apiKey，接收端免鉴权接受任意已有会话。仍然走同一个 HTTP 接口，不做本地绕过。',
    '请求头带 Idempotency-Key: <id>；给出非空 apiKey 时同时带 Authorization: Bearer <apiKey>。',
    '回执合并接收端响应与 HTTP status，含 ok、id、sessionId、accepted、duplicate 等字段；202 表示已受理，',
    '200 duplicate 表示此前已投递。非 2xx 会抛以 "Connect HTTP <status> on POST /api/ea2a/message" 开头的错误；',
    '先读错误再决定是否重试，超时后不要盲目重发同一条消息。',
  ].join('\n'),
};

const CONNECT_RECEIVE_SKILL = {
  name: 'connect-ea2a-inbox',
  description: 'EA2A inbound on DSH: POST /api/ea2a/message accepts EA2A v1 envelopes for any existing DSH session through to.sessionId. Authentication is enforced only while at least one EA2A key is enabled; with no enabled key the endpoint is unauthenticated.',
  whenToUse: '当用户要让别的软件或另一个 DSH 会话向本 DSH 的某个会话投递 EA2A 消息、排查连接目标地址或 EA2A Key 时使用。',
  source: 'bundled',
  content: [
    '# Receiving EA2A messages (DSH side)',
    '',
    'mode: receive 在 DSH 进程里起一个 HTTP 服务，不需要 Agent 调用工具：',
    '  GET  /api/health          回 { ok, service: "connect-receive", sessionId: null, routing: "to.sessionId" }',
    '  POST /api/ea2a/message    校验 EA2A v1 信封并投给 to.sessionId 指定的 DSH 会话',
    '默认监听 127.0.0.1:3421；listenHost 可以显式改为非回环地址。没有固定 inbox：to.sessionId 指向哪个已存在的 DSH 会话，消息就投到哪里。',
    '',
    'to.sessionId 必须是 1–128 字符的 [A-Za-z0-9._-]，不能是 "." 或 ".."。已有活 Agent 直接使用；',
    '已持久化但离线的会话按 DSH 的普通会话恢复策略恢复；不创建新会话；不存在回 404。',
    '投递是一条 user 角色消息并唤醒该会话，正文以 [外部 Agent <来源标注>] 开头；',
    'text 与 images 至少一项非空，images 会转成 DSH 图像附件（attachments 支持的图片类型，',
    '最多 10 条、单条 2 MiB、合计 8 MiB）。',
    '',
    '鉴权开关是当前 Key 表里是否存在 enabled=true 的 EA2A Key，按每次请求读取：',
    '- 没有启用 Key：POST /api/ea2a/message 免鉴权，可以不带 Authorization；Authorization 头被忽略（旧或坏的令牌也不会回 401）；',
    '  所有已存在的 DSH 会话可达；请求不更新任何 Key 的 lastUsedAt；去重使用独立的匿名命名空间。',
    '- 有启用 Key：必须带 Authorization: Bearer <EA2A Key>；缺失、格式不对或摘要不匹配回 401 unauthorized；',
    '  Key 停用回 403 forbidden；Key 的会话范围 all/allow/deny 照旧，范围不允许回 403；范围判定在检查会话是否存在之前。',
    '- 动态创建、启用、停用、删除 Key 从下一次请求生效。停用的 Key 仍保留，可重新启用。',
    '',
    'Key 来自同包 EA2A Key 表（keyFile）。admin 入口的本地管理页默认是 http://127.0.0.1:3422/，',
    '用来创建、改名、调整会话范围、启停和删除 Key；令牌只在创建时显示一次，文件只存摘要。',
    '启用接收入口前建议先启用 connect-admin 入口并创建 Key；管理入口独立运行，不依赖接收入口，四个入口的启用顺序不限。',
    '接收入口启动时如果没有启用 Key，会记录警告 "connect receive EA2A is unauthenticated: no enabled EA2A key; configure an API Key through connect-admin first"，仍然启动并监听。',
    '',
    'Connect 发送方：在 Connect 的 data/remote-comm/targets.json 加目标，baseUrl 写完整 URL',
    'http://127.0.0.1:3421/api/ea2a/message（Connect 原样 POST，不追加路径），keyEnv 或 keyFile 提供上面的 Key',
    '（keyEnv 是 Connect 进程里的环境变量名，其值是上面的 EA2A Key 令牌）；',
    '也可以从 Connect 的 remote-send 或别的 EA2A 发送端发送，to 写 { sessionId: "<DSH 会话 ID>" }。',
    'DSH 自己发送：用 connect_comm，baseUrl 填 DSH 接收入口的根地址（如 http://127.0.0.1:3421），',
    'sessionId 填目标 DSH 会话 ID，apiKey 填本 DSH Key 表内启用且允许目标会话的 Key；本 DSH 当前没有启用 Key 时可以省略 apiKey。',
    '',
    '信封：{ version: 1, id, from?, to: { sessionId }, text, images?, replyTo?, t? }。',
    'version 只接受 1；id 为 1–200 字符 [A-Za-z0-9._:-]；from 只接受 instance、agent、name、about；',
    'to 只接受 sessionId；未知字段与 from.address 回 400；text 最长 65536 字符；from 字段长度上限为',
    'instance 128、agent 128、name 200、about 300；replyTo 最长 200。from 可省略；没有 agent 时来源标为未知外部 Agent。',
    'Idempotency-Key 可省略，给了必须等于 id。去重键由 Key id、from.instance、from.agent、to.sessionId 与 id 组成；',
    '免鉴权请求使用独立的匿名命名空间，不与任何 Key id 相撞。',
    '同一键重复回 200 { ok: true, accepted: false, duplicate: true, id } 且不再次注入；',
    '首次成功回 202 { ok: true, accepted: true, id, sessionId }。去重表在内存中，最多 1000 条，进程重启清空；',
    '首投失败不记入去重。',
    '状态码：没有启用 Key 时请求不因 Authorization 被拒绝；有启用 Key 时 401 无效或缺失令牌、403 Key 停用或超出会话范围；',
    '404 会话不存在；409 会话忙或另一个写者持有；',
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

/** 取这次请求的令牌：远程控制读环境变量；connect_comm 用调用参数给出的 apiKey；没有就是空串。 */
function authTokenOf(auth) {
  if (!auth) return '';
  if (auth.env) return tokenOf(auth.env);
  return typeof auth.token === 'string' ? auth.token : '';
}

/** 错误文本或响应若原样回显请求头，也不让秘密进入工具返回值。 */
function redactText(text, secret) {
  if (!secret) return String(text);
  return String(text).split(secret).join('[redacted]');
}

function redactValue(value, secret) {
  if (!secret) return value;
  if (typeof value === 'string') return redactText(value, secret);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secret));
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = redactValue(item, secret);
    return copy;
  }
  return value;
}

/** 一次请求：连接失败、超时、非 2xx 都变成可读的错误，正文最多留一小段。 */
async function request(url, cfg, method, path, body, signal, auth, extraHeaders) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const relay = () => controller.abort();
  let secret = '';
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', relay, { once: true });
  }
  try {
    secret = authTokenOf(auth);
    const headers = Object.assign({}, extraHeaders || {});
    if (secret) headers.authorization = 'Bearer ' + secret;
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
      const reason = redactText(data && data.error ? String(data.error) : String(text || '').slice(0, 300), secret);
      throw new Error('Connect HTTP ' + res.status + ' on ' + method + ' ' + path + ': ' + reason);
    }
    return { status: res.status, data };
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('Connect request timed out after ' + cfg.timeoutMs + 'ms: ' + method + ' ' + path);
    }
    if (secret && error && typeof error.message === 'string' && error.message.includes(secret)) {
      throw new Error(redactText(error.message, secret));
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}

/** 工具参数里的对象：对象原样用，字符串按 JSON 解析，缺省为空对象。 */
function objectOf(value, label) {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new Error(label + ' must be a JSON object, got ' + JSON.stringify(value));
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    throw new Error(label + ' must be a JSON object, got ' + JSON.stringify(value));
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be an object, got ' + JSON.stringify(value));
  }
  return value;
}

function argsOf(value) {
  return objectOf(value, 'args');
}

function fieldsOf(value) {
  return objectOf(value, 'fields');
}

/** connect_comm 的 apiKey：空或省略表示不发送 Authorization；值本身不进入错误文本。 */
function apiKeyOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('connect_comm apiKey must be a string');
  const text = value.trim();
  if (!text) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error('connect_comm apiKey must not contain control characters');
  }
  return text;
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

const REMOTE_META_PATH = '/api/meta';
const REMOTE_ACTION_PATH = '/api/action';
const REMOTE_ACTIONS_PATH = '/api/actions';

/** 远程控制的一个动作：fields 原样合并 action 后 POST /api/action；权限由 Connect 判断。 */
function remoteAction(baseUrl, cfg, action, fields, signal) {
  const body = Object.assign({}, fields || {}, { action });
  return request(baseUrl, cfg, 'POST', REMOTE_ACTION_PATH, body, signal, { env: cfg.keyEnv })
    .then((res) => res.data);
}

/** 读取 remote-control 的只读接口；返回远端 JSON 原文。 */
function remoteGet(baseUrl, cfg, path, signal) {
  return request(baseUrl, cfg, 'GET', path, undefined, signal, { env: cfg.keyEnv })
    .then((res) => res.data);
}

/** 把 GET /api/meta 的 conversations 与 workspaces 整理成原有会话摘要的六个字段。 */
function sessionsOfMeta(meta) {
  const data = meta && typeof meta === 'object' ? meta : {};
  const pathById = new Map();
  for (const row of Array.isArray(data.workspaces) ? data.workspaces : []) {
    if (row && row.id !== undefined) pathById.set(String(row.id), String(row.path || ''));
  }
  const rows = Array.isArray(data.conversations) ? data.conversations : [];
  return rows.filter((row) => row && row.id !== undefined).map((row) => ({
    sessionId: String(row.id),
    title: String(row.title || ''),
    workspace: pathById.get(String(row.workspaceId || '')) || '',
    mode: String(row.mode || ''),
    permission: String(row.permissionPreset || ''),
    busy: row.pending === true,
  }));
}

/** 使用入口：远程控制 Key 授权，会话列表、读 meta 与动作目录、常用会话操作与通用动作五个工具。 */
function applyUse(ctx, cfg) {
  ctx.tools.register(defineTool({
    name: 'connect_control',
    description: 'Run one common session operation on a Connect instance through its action API. Pass baseUrl, the root URL of that Connect instance for this call (for example http://127.0.0.1:3399), on every call; there is no configured target. Use connect_sessions with the same baseUrl to obtain a sessionId. action=message posts {action:"send-message", conversationId: sessionId, text} to /api/action; action=command posts {action:"session-command-run", sessionId, command, args?}; action=stop posts {action:"interrupt", conversationId: sessionId}. message needs text; command needs command and accepts an optional args object; stop takes no extra fields. For other actions permitted to the key use connect_action. Requires a remote control key with the conversation permission.',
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
      const signal = exec && exec.signal;
      if (action === 'message') {
        const text = args.text === undefined ? '' : String(args.text);
        if (!text.trim()) throw new Error('connect_control action=message needs non-empty text');
        return remoteAction(baseUrl, cfg, 'send-message', { conversationId: sessionId, text }, signal);
      }
      if (action === 'command') {
        const command = args.command === undefined ? '' : String(args.command).trim();
        if (!command) throw new Error('connect_control action=command needs a non-empty command');
        const fields = { sessionId, command };
        if (args.args !== undefined && args.args !== null) fields.args = argsOf(args.args);
        return remoteAction(baseUrl, cfg, 'session-command-run', fields, signal);
      }
      if (action === 'stop') {
        return remoteAction(baseUrl, cfg, 'interrupt', { conversationId: sessionId }, signal);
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
    description: 'List the conversations of a Connect instance through GET {baseUrl}/api/meta: returns { ok: true, sessions } with sessionId, title, workspace, mode, permission, busy, derived from the meta conversations and workspaces. Pass baseUrl, the root URL of the Connect instance (for example http://127.0.0.1:3399), on every call; there is no configured target. Use it before addressing a session by id. Requires a remote control key with the conversation permission.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the Connect instance to list sessions from, for example http://127.0.0.1:3399. Pass it on every call.',
      },
    },
    output: outputOf(),
    async execute(args, exec) {
      const baseUrl = baseUrlOf(args.baseUrl, 'connect_sessions');
      const meta = await remoteGet(baseUrl, cfg, REMOTE_META_PATH, exec && exec.signal);
      return { ok: true, sessions: sessionsOfMeta(meta) };
    },
    presentCall() {
      return { card: 'generic', kind: 'read', title: 'List Connect sessions' };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'connect_actions',
    description: 'Read the action catalog of a Connect instance: GET {baseUrl}/api/actions. Returns the Connect response unchanged; the catalog and which actions the remote control key may run are decided by Connect, not by this tool. Pass baseUrl, the root URL of the Connect instance (for example http://127.0.0.1:3399), on every call; there is no configured target. Use it before connect_action.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the Connect instance whose action catalog to read, for example http://127.0.0.1:3399. Pass it on every call.',
      },
    },
    output: outputOf(),
    async execute(args, exec) {
      const baseUrl = baseUrlOf(args.baseUrl, 'connect_actions');
      return remoteGet(baseUrl, cfg, REMOTE_ACTIONS_PATH, exec && exec.signal);
    },
    presentCall() {
      return { card: 'generic', kind: 'read', title: 'List Connect actions' };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'connect_meta',
    description: 'Read the permission-filtered meta of a Connect instance: GET {baseUrl}/api/meta. Returns the Connect response unchanged; which fields are present is decided and filtered by Connect for the configured remote control key. This tool does not add or filter fields, and does not decide permissions. Pass baseUrl, the root URL of the Connect instance (for example http://127.0.0.1:3399), on every call; there is no configured target.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the Connect instance whose meta to read, for example http://127.0.0.1:3399. Pass it on every call.',
      },
    },
    output: outputOf(),
    async execute(args, exec) {
      const baseUrl = baseUrlOf(args.baseUrl, 'connect_meta');
      return remoteGet(baseUrl, cfg, REMOTE_META_PATH, exec && exec.signal);
    },
    presentCall() {
      return { card: 'generic', kind: 'read', title: 'Read Connect meta' };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'connect_action',
    description: 'Run an action permitted to the remote control key on a Connect instance: POST {baseUrl}/api/action with the optional fields object merged with action. The action catalog and each action\'s fields are provided by GET {baseUrl}/api/actions; this tool has no local action list and does not decide permissions. Pass baseUrl on every call; there is no configured target.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the Connect instance this call targets, for example http://127.0.0.1:3399. Pass it on every call; there is no configured fallback.',
      },
      action: {
        type: 'string',
        required: true,
        description: 'Action name from GET {baseUrl}/api/actions',
      },
      fields: {
        type: 'json',
        description: 'Optional object of additional action fields, merged into the POST body; it must not contain action.',
      },
    },
    output: outputOf(),
    async execute(args, exec) {
      const baseUrl = baseUrlOf(args.baseUrl, 'connect_action');
      const action = args.action === undefined ? '' : String(args.action).trim();
      if (!action) throw new Error('connect_action needs a non-empty action');
      const fields = fieldsOf(args.fields);
      if (Object.prototype.hasOwnProperty.call(fields, 'action')) {
        throw new Error('connect_action fields must not contain action; pass it as the action argument');
      }
      return remoteAction(baseUrl, cfg, action, fields, exec && exec.signal);
    },
    presentCall(args) {
      return { card: 'generic', kind: 'other', title: 'Connect action: ' + String(args.action || '') };
    },
  }));
}

/** 通信入口：apiKey 可选，按 EA2A v1 信封发往任意终点。 */
function applyComm(ctx, cfg) {
  ctx.tools.register(defineTool({
    name: 'connect_comm',
    description: 'Send one EA2A v1 Agent message from the calling DSH session to any EA2A endpoint: a Connect instance, the DSH receive endpoint, or another software. Pass baseUrl, the root URL of the receiving endpoint (for example http://127.0.0.1:3400 for Connect remote-comm, or http://127.0.0.1:3421 for the DSH receive endpoint), on every call; the tool posts to {baseUrl}/api/ea2a/message and there is no configured fallback. Optional apiKey is the EA2A API key for this call: a non-empty value adds Authorization: Bearer <apiKey>; omit it or pass an empty string to send no Authorization header (use that when the receiver has no enabled EA2A keys and is unauthenticated). apiKey is a secret: never repeat it, put it in id/about/replyTo, or log it. sessionId names the receiving session. text and images are the content (at least one is required); about is your optional self description; replyTo is an optional earlier message id; id is optional and lets a retry reuse the same envelope id. Idempotency-Key equals the envelope id. from.agent and from.name are the calling DSH session id and title; from.instance is configured.',
    parameters: {
      baseUrl: {
        type: 'string',
        required: true,
        description: 'Root URL of the receiving EA2A endpoint for this call, for example http://127.0.0.1:3400 (Connect remote-comm) or http://127.0.0.1:3421 (DSH receive). The tool posts to {baseUrl}/api/ea2a/message; there is no configured fallback.',
      },
      apiKey: {
        type: 'string',
        description: 'Optional EA2A API key for this call. A non-empty value is sent as Authorization: Bearer <apiKey>; omit or pass an empty string to send no Authorization header (a receiver with no enabled EA2A keys is unauthenticated). It is a secret: never repeat it, put it in id/about/replyTo, or log it.',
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
      const apiKey = apiKeyOf(args.apiKey);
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
      const res = await request(baseUrl, cfg, 'POST', EA2A_RECEIVE_PATH, body, exec && exec.signal,
        apiKey ? { token: apiKey } : null, { 'idempotency-key': id });
      return redactValue(Object.assign({ ok: true, id }, res.data || {}, { status: res.status }), apiKey);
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
