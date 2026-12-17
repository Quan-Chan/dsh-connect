# Connect 互联 bundle（DSH 侧）

本包是 DeepSeek Harness 的 Host 插件 bundle，按 Apache License 2.0（Apache-2.0）发布。许可全文见同目录 [LICENSE](LICENSE)，版权与来源说明见 [NOTICE](NOTICE)。

同一个包提供使用、通信、接收三个插件入口。使用入口调用 Connect 的 remote-control HTTP 接口，通信入口调用 Connect 的 EA2A 接收接口，接收入口在 DSH 侧起一个 HTTP 服务，接收 Connect 经 EA2A 出站目标投来的消息。

| 插件入口 | 行标识 | 工具 / 路径 | 对端接口 | 作用 |
| --- | --- | --- | --- | --- |
| 使用 | `include:connect-use` | 工具 `connect_control`、`connect_sessions` | Connect remote-control：`GET /api/sessions`、`POST /api/sessions/:id/messages`、`POST /api/sessions/:id/commands`、`POST /api/sessions/:id/stop` | 列出会话；向会话发消息、执行会话命令、停止当前回复 |
| 通信 | `include:connect-comm` | 工具 `connect_comm` | Connect remote-comm：`POST /api/ea2a/message`（EA2A v1） | 以 DSH 实例身份向 Connect 的指定会话发送 Agent 消息 |
| 接收 | `include:connect-receive` | DSH 自建 `POST /api/ea2a/message` | Connect remote-comm 的 EA2A 出站目标 | 接收 Connect 的 EA2A v1 信封并注入配置的 DSH 会话 |

使用入口默认连 `http://127.0.0.1:3399`，通信入口默认连 `http://127.0.0.1:3400`，接收入口默认监听 `http://127.0.0.1:3421`。接收入口的 `POST /api/ea2a/message` 是本包在 DSH 侧启动的路径，不是 Connect 的接口；它接收与 Connect 相同的 EA2A v1 信封。Connect 以目标表 `baseUrl` 的完整 URL 为出站地址，不在其后追加路径。

## 文件

```text
dsh-connect/
├── package.json
├── cordis.patch.yml
├── index.js
├── locale/{zh,en}.json
├── icon.svg
├── LICENSE
├── NOTICE
├── README.md
└── verify/
    ├── verify.mjs
    └── dsh-tools-stub.mjs
```

## 前置

1. Connect 正在运行，且 `remote-control`、`remote-comm` 已启动。实际监听地址以 Connect 模块启动日志 `remote-control listening: ...` 与 `remote-comm listening: ...` 里的 `host`、`port` 为准；remote-comm 的端口被占用时会改用后续端口。
2. 使用入口需要 Connect 远程控制 Key，且带 `conversation` 权限；通信入口需要 Connect EA2A Key，且该 Key 的会话范围能到达目标会话。两类 Key 分属 `data/remote-control/keys.json` 与 `data/remote-comm/keys.json`，互不通用。把 Key 原文放进 DSH 进程的环境变量 `CONNECT_REMOTE_KEY` 与 `CONNECT_COMM_KEY`，或者把 `keyEnv`、`commKeyEnv` 改成实际的环境变量名。
3. Key 原文只放环境变量，不写进 `cordis.patch.yml`。
4. 接收入口把 `commKeyEnv` 所指环境变量的值当 Bearer 校验令牌。Connect 的 `data/remote-comm/targets.json` 目标行也要取到同一个值：`keyEnv` 写 Connect 进程的环境变量名，或者用 `keyFile` 指向只含令牌的文件（相对 Connect 仓库根目录解析）。目标表由 Connect 的 remote-comm 读取，文件变化后自动重读。

## 安装

DSH 的 `plugin_manager` 工具按下面的步骤安装本包。安装目标用 `file:` 前缀，后面跟本目录的绝对路径；下面以当前目录 `D:\其他\OpenCode\dsh-connect` 为例。

1. `install_bundle`，`target` 填 `file:D:\其他\OpenCode\dsh-connect`。
2. `set_bundle` 启用这个 bundle。
3. `set_plugin` 启用三行入口：`include:connect-use`、`include:connect-comm`、`include:connect-receive`。`list_plugins` 返回的行标识就是这几个值。
4. 确认 `connect_control`、`connect_sessions`、`connect_comm` 出现在工具表；接收入口在 DSH 日志里打印 `connect receive listening: host=127.0.0.1 port=3421 sessionId=dsh-connect-inbox`。

配置改动走 `cordis.patch.yml` 的 `config`，不要手写 profile 的 `package.json` 或 `cordis.patch.yml`。

## 配置

| 键 | 默认值 | 入口 | 作用 |
| --- | --- | --- | --- |
| `mode` | `use` | 全部 | `use`、`comm`、`receive` 三选一 |
| `baseUrl` | `http://127.0.0.1:3399` | use | Connect remote-control 根地址 |
| `keyEnv` | `CONNECT_REMOTE_KEY` | use | 远程控制 Key 的环境变量名 |
| `commBaseUrl` | `http://127.0.0.1:3400`；只写了 `baseUrl` 而未写它时取 `baseUrl` | comm | Connect remote-comm 根地址 |
| `commKeyEnv` | `CONNECT_COMM_KEY` | comm、receive | 通信 Key / 接收入口 Bearer 令牌的环境变量名 |
| `instanceName` | `dsh` | comm | 出站信封的 `from.instance` |
| `agentId` | 空 | comm | 出站信封的 `from.agent`；空则省略 |
| `agentName` | 空 | comm | 出站信封的 `from.name`；空则省略 |
| `timeoutMs` | `15000` | use、comm | 单次 HTTP 请求超时（毫秒） |
| `listenHost` | `127.0.0.1` | receive | 接收入口监听地址 |
| `listenPort` | `3421` | receive | 接收入口监听端口；`0` 表示由系统分配，实际值看启动日志 |
| `sessionId` | `dsh-connect-inbox` | receive | 收到的消息注入哪个 DSH 会话；也是信封 `to.sessionId` 必须等于的值 |
| `provider` / `model` | 空 | receive | 目标会话不存在时恢复或新建用的模型；不写时取 DSH 的默认模型 |
| `cwd` | 空 | receive | 新建接收会话时的工作目录；不写时用 DSH 进程的当前目录 |
| `maxBodyBytes` | `1048576` | receive | 入站请求体上限（字节） |

## 使用入口

需要远程控制 Key 的 `conversation` 权限。`connect_sessions` 无参数，调用 `GET /api/sessions`，返回 `{ ok, sessions }`，每项含 `sessionId`、`title`、`workspace`、`mode`、`permission`、`busy`。

`connect_control` 用 `action` 选择一个会话操作，`sessionId` 必填：

| action | 请求 | 其他参数 |
| --- | --- | --- |
| `message` | `POST /api/sessions/<sessionId>/messages`，正文 `{ "text": "..." }` | `text` 必须是非空字符串 |
| `command` | `POST /api/sessions/<sessionId>/commands`，正文 `{ "command": "...", "args": {...} }` | `command` 必填，取 Connect 当前会话命令清单里的命令标识；`args` 可选，必须是对象 |
| `stop` | `POST /api/sessions/<sessionId>/stop`，正文 `{}` | 无 |

会话命令的清单来自 Connect 的 `data/session-command/commands.json`，默认有 `compact` 与 `interrupt`，都不带参数。`args` 按清单里该命令声明的参数名填写。

成功响应原样返回 Connect 的正文。`message`、`command`、`stop` 成功时 Connect 都回 202；202 只表示 Connect 已经受理请求，不表示会话已经回答或命令已经执行完毕。Connect 对未知命令或参数不符回 400，对不存在的会话回 404，缺少权限回 403；工具把非 2xx 转成 `Connect HTTP <status> on ...` 错误。

本包只封装上述会话操作，remote-control 的其他路由没有对应工具。

## 通信入口

`connect_comm` 发送一条 Agent 消息到 Connect 的指定会话。参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `sessionId` | 是 | 接收的 Connect 会话标识，即 `to.sessionId` |
| `text` | 否 | 消息文本；与 `images` 至少一项非空 |
| `images` | 否 | `{ name?, mime, dataUrl }` 数组；条数、大小和 `dataUrl` 形状由 Connect 校验 |
| `about` | 否 | 自述，写入 `from.about` |
| `replyTo` | 否 | 被回复的先前消息标识 |

请求为 `POST <commBaseUrl>/api/ea2a/message`，头是 `Authorization: Bearer <commKeyEnv 的值>`、`Content-Type: application/json`、`Idempotency-Key: <信封 id>`。正文是 EA2A v1 信封：

```json
{
  "version": 1,
  "id": "msg-…",
  "from": { "instance": "dsh", "agent": "…", "name": "…", "about": "…" },
  "to": { "sessionId": "conv-1" },
  "text": "…",
  "images": [],
  "replyTo": "…",
  "t": "2026-12-17T00:00:00.000Z"
}
```

每次调用生成新的 `id`。`from.instance` 取 `instanceName`；`from.agent`、`from.name` 分别取 `agentId`、`agentName`，为空时省略；给出 `about` 时写入 `from.about`；给出 `images`、`replyTo` 时写入对应顶层字段；`to` 只有 `sessionId`。Connect 的接收规则是 `to` 只接受 `sessionId`、`from` 只接受 `instance`、`agent`、`name`、`about`，未知字段回 400；成功回 202，同一 Key、实例、Agent、目标会话与 `id` 重发回 200 并带 `duplicate: true`。

工具把 Connect 的响应与 HTTP `status` 一起返回。`connect_comm` 不重试，调用一次生成一个新 `id`。

## 接收入口

`mode: receive` 在 DSH 进程内监听 `listenHost:listenPort`。这个入口是 DSH 侧自建服务，路径不是 Connect 的路由：

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/health` | 返回 `{ ok: true, service: "connect-receive", sessionId }` |
| POST | `/api/ea2a/message` | 校验 EA2A v1 信封并注入 `sessionId` 配置的 DSH 会话 |
| 其他路径 |  | 404；同一路径的非 POST 回 405 |

### Connect 目标表

编辑 Connect 仓库的 `data/remote-comm/targets.json`：

```json
{
  "version": 1,
  "targets": [
    {
      "id": "dsh-receiver",
      "name": "DSH receiver",
      "baseUrl": "http://127.0.0.1:3421/api/ea2a/message",
      "keyEnv": "DSH_RECEIVE_TOKEN",
      "enabled": true
    }
  ]
}
```

`baseUrl` 写完整 URL：Connect 直接把 EA2A 信封 `POST` 到这个地址，不追加 `/api/ea2a/message` 等任何路径。`keyEnv` 是 Connect 进程里的环境变量名，它的值与 DSH 进程里 `commKeyEnv` 指向的值必须相同；也可以用 `keyFile`。Connect 发给目标的请求带 `Authorization: Bearer <目标令牌>`、`Content-Type: application/json` 与 `Idempotency-Key: <信封 id>`。

### 发起投递

Connect 侧 Agent 调用 `remote-send` 工具，`target` 填 `dsh-receiver`，`to` 写 `{ "sessionId": "dsh-connect-inbox" }`（必须等于 DSH 的 `sessionId` 配置），`text` 写正文。

也可以向 Connect remote-comm 的 `POST http://127.0.0.1:3400/api/ea2a/send` 发请求，带 Connect EA2A Key：

```json
{
  "target": "dsh-receiver",
  "to": { "sessionId": "dsh-connect-inbox" },
  "text": "hello",
  "from": { "agent": "conv-local-1", "name": "主 Agent", "about": "负责调度" }
}
```

`remote-comm` 以自己的 `instance`（默认 `connect-local`）和这里的 `from` 组装 v1 信封，再投递到目标行的 `baseUrl`。发送成功回 202；投递失败按 Connect 的规则重试并回 502。

### 校验与幂等

- Bearer：`Authorization: Bearer <commKeyEnv 的值>`；缺失或不对回 401。`commKeyEnv` 环境变量为空回 503。
- 媒体类型：必须 `application/json`（可带 `charset=utf-8` 或 `charset=utf8`）；其他回 415。
- 信封：JSON 对象；`version` 必须是 1；`id` 是 1 到 200 字符的 `[A-Za-z0-9._:-]`；`to` 只接受 `sessionId` 且必须等于本入口的 `sessionId` 配置；`text` 必须是非空字符串（上限 65536 字符）；`from` 只接受 `instance`、`agent`、`name`、`about`；`replyTo`、`t` 可选；未知字段与 `from.address` 回 400。`images` 给了必须是数组，但当前不映射成 DSH 图像附件，只投递文本。
- `Idempotency-Key` 可省略；给了必须等于 `id`，否则回 400。
- 首次成功回 202 `{ ok: true, accepted: true, id, sessionId }`。同一 `id` 的后续请求回 200 `{ ok: true, accepted: false, duplicate: true, id }`，不再注入，也不比较正文。去重表在内存里，最多 1000 条，进程重启后清空。注入失败不记入去重，重试可以再次注入。
- 成功注入表现为一条 DSH 用户角色消息，正文以 `[外部 Agent <来源标注>] ` 开头并后接 `text`；来源标注按 `instance/agent`、`name`、`about` 拼接；`source` 是 `{ kind: "user" }`。`from` 省略或没有 `agent` 时按未知的外部 Agent 标注。
- 目标会话已有活 Agent 时直接 `followup`；否则先尝试恢复 `sessionId` 对应的持久会话，再按 `provider`/`model` 或 DSH 默认模型新建。`cwd` 用于新建时的 `meta.cwd`。

## 验证

```bash
node --check index.js
node verify/verify.mjs
```

`verify/verify.mjs` 用 `node:module` 的 resolve hook 把 `@deepseek-ai/dsh-tools` 换成本地测试桩，用假 DSH 上下文调用 `apply`，并对本地假 HTTP 服务断言：

- `connect_sessions`：`GET /api/sessions` 与 `Authorization: Bearer <远程控制 Key>`。
- `connect_control`：`POST /api/sessions/:id/messages`、`/commands`、`/stop` 的路径、方法、正文；未知 action 不发请求。
- `connect_comm`：`POST /api/ea2a/message`；`version: 1`、`id`、`from`、`to`、`text`、`images`、`replyTo`、`t`；`Idempotency-Key` 等于 `id`，Bearer 用通信 Key；200 duplicate 回执保留。
- 接收入口：Bearer 401、媒体类型 415、版本/字段/`to.sessionId` 校验 400、`Idempotency-Key` 不一致 400、重复回 200 duplicate 且不重复注入、成功 202 并注入配置的 DSH 会话。

本轮结果：`node --check index.js` 通过；`node verify/verify.mjs` 14 组检查通过。

未验证：没有在真实 DSH 中加载本 bundle，也没有与真实 Connect 实例联调；`ctx.get('agents')` / `followup`、真实会话恢复与新建、真实 DSH 环境变量与插件管理器交互均未在本轮验证。

## 未解决

- 接收入口的 `images` 不映射为 DSH 图像附件，只投递 `text`；仅有图片的信封因 `text` 非空校验被拒绝。

## 许可

Apache License 2.0（Apache-2.0），Copyright 2026 The dsh-connect Authors。全文见 [LICENSE](LICENSE)，版权与来源说明见 [NOTICE](NOTICE)。`@deepseek-ai/dsh-tools` 是 peer dependency，由 DSH 运行时提供，不随本包分发。
