# Connect 互联 bundle（DSH 侧）

本包是 DeepSeek Harness 的 Host 插件 bundle，按 Apache License 2.0（Apache-2.0）发布。许可全文见同目录 [LICENSE](LICENSE)，版权与来源说明见 [NOTICE](NOTICE)。运行环境为 DSH `0.3.0-rc.2`。

同一个包提供四个插件入口：使用入口调用 Connect remote-control 的 `GET /api/meta` 与 `POST /api/action`；通信入口调用任意 EA2A 接收端点的 `POST /api/ea2a/message`；接收入口在 DSH 侧启动 HTTP 服务，按信封 `to.sessionId` 把消息投给指定的 DSH 会话，当前没有启用 EA2A Key 时免鉴权；管理入口提供本机 EA2A Key 管理页与本机管理 API。

| 插件入口 | 行标识 | 工具 / 路径 | 对端接口 | 作用 |
| --- | --- | --- | --- | --- |
| 使用 | `include:connect-use` | 工具 `connect_control`、`connect_sessions`、`connect_action`、`connect_actions`、`connect_meta` | Connect remote-control：`GET /api/meta`、`POST /api/action`、`GET /api/actions` | 读取权限裁剪后的 meta 与动作目录；列出会话；向会话发消息、执行会话命令、停止当前回复；调用目录内允许的其他动作 |
| 通信 | `include:connect-comm` | 工具 `connect_comm` | 任意 EA2A v1 终点：`POST {baseUrl}/api/ea2a/message` | 以当前 DSH 会话身份向目标端点指定会话发送 Agent 消息；`apiKey` 可选 |
| 接收 | `include:connect-receive` | DSH 自建 `POST /api/ea2a/message` | 任意 EA2A 发送端，包括 Connect remote-comm 与 DSH 自己 | 按当前 Key 表鉴权（没有启用 Key 时免鉴权），按 `to.sessionId` 投递到指定 DSH 会话 |
| 管理 | `include:connect-admin` | 本机管理页 `/` 与 `/api/ea2a/keys` | 无 | 创建、改名、调整会话范围、启停与删除 EA2A Key |

接收入口默认监听 `http://127.0.0.1:3421`，管理入口默认监听 `http://127.0.0.1:3422`。接收入口的 `POST /api/ea2a/message` 是本包在 DSH 侧启动的路径，不是 Connect 的接口；Connect 以目标表 `baseUrl` 的完整 URL 为出站地址，不在其后追加路径。

## 每次调用指定 baseUrl

本包在配置里不保存目标实例地址，也不设默认地址。`connect_sessions`、`connect_control`、`connect_action`、`connect_actions`、`connect_meta`、`connect_comm` 都把 `baseUrl` 作为必填调用参数：

- `connect_sessions` / `connect_control` / `connect_action` / `connect_actions` / `connect_meta`：`baseUrl` 是那一个 Connect 实例 remote-control 接口的根地址，例如 `http://127.0.0.1:3399`。`connect_sessions` 与 `connect_meta` 请求 `/api/meta`；`connect_control` 与 `connect_action` 请求 `/api/action`；`connect_actions` 请求 `/api/actions`。
- `connect_comm`：`baseUrl` 是接收 EA2A 消息的端点根地址。Connect remote-comm 例如 `http://127.0.0.1:3400`，本 DSH 接收入口例如 `http://127.0.0.1:3421`。工具请求 `{baseUrl}/api/ea2a/message`。

`baseUrl` 须带 `http://` 或 `https://`，末尾多余的 `/` 会被去掉。缺省或空串在调用时报错，不会回退到任何默认地址。配置里残留 `baseUrl` 或 `commBaseUrl` 会在启动时报错。

## Skill

每个工具入口 / 接收入口在启用时通过 DSH 的 `skills` 服务注册一份使用说明（`source: bundled`）：

| 入口 | Skill 名 | 告诉 Agent 什么 |
| --- | --- | --- |
| 使用 | `connect-remote-control` | 用 `connect_meta({ baseUrl })` 读原始 meta，用 `connect_actions({ baseUrl })` 读动作目录，用 `connect_sessions({ baseUrl })` 取 sessionId；`connect_control` 的三个常用操作走 `POST /api/action`；用 `connect_action({ baseUrl, action, fields? })` 调用目录内的其他动作；每个参数、错误与不要传密钥 |
| 通信 | `connect-ea2a-outbound` | `connect_comm({ baseUrl, apiKey?, sessionId, text?, images?, about?, replyTo?, id? })`；可选 apiKey 是秘密，省略或空串时不带 Authorization 头；EA2A v1 信封、当前 DSH 会话来源、幂等重试与 Key 范围；可发给 Connect、DSH 或别的 EA2A 软件 |
| 接收 | `connect-ea2a-inbox` | DSH 侧监听地址与路径、`to.sessionId` 路由任意 DSH 会话、没有启用 Key 时免鉴权、Key 表与范围、状态码、启动警告与幂等、Connect 目标表与本 DSH 发送方式 |

Agent 在没有看过工具用法时会先读对应的 skill，再调用工具。skill 由插件代码通过 `ctx.skills.register` 注册，不依赖工作区里的文件；若 DSH 没有提供 `skills` 服务，入口会在依赖解析时报告缺失。管理入口不注册 skill，也不注册工具。

## 文件

```text
dsh-connect/
├── package.json
├── cordis.patch.yml
├── index.js
├── lib/
│   ├── ea2a-keys.js      # Key 表、摘要、范围、鉴权
│   ├── http.js           # HTTP 响应、请求体与令牌比较
│   ├── receive.js        # POST /api/ea2a/message 与按会话投递
│   ├── admin.js          # 本机 Key 管理 API
│   └── admin.html        # 本机 Key 管理页面
├── locale/{zh,en}.json
├── LICENSE
├── NOTICE
├── README.md
├── 任务信息/
└── verify/
    ├── verify.mjs
    └── dsh-tools-stub.mjs
```

## 前置与版本

1. 运行 DSH `0.3.0-rc.2`。`package.json` 的 `engines.dsh` 为 `^0.3.0-rc.2`，`peerDependencies` 的 `@deepseek-ai/dsh-tools` 为 `^0.3.0-rc.2`。`@deepseek-ai/dsh-tools` 由 DSH 运行时提供，不随本包分发。
2. Connect 侧需要运行 `remote-control`（使用入口）或 `remote-comm`（Connect 作为 EA2A 发送方或接收方时）。记下实际监听地址，调用时作为 `baseUrl` 传入。使用入口通过 Connect remote-control 的 `GET /api/meta`、`POST /api/action` 与 `GET /api/actions` 工作；动作目录与各动作的字段以远端 `/api/actions` 为准。
3. 使用入口需要 Connect 远程控制 Key，且带 `conversation` 权限。把 Key 原文放进 DSH 进程的环境变量 `CONNECT_REMOTE_KEY`，或者把 `keyEnv` 改成实际的环境变量名。
4. 通信入口的 EA2A Key 通过每次调用的 `apiKey` 参数给出：发给有启用 Key 的接收端时，`apiKey` 写有效且启用的 EA2A Key（Connect remote-comm Key 表或本 DSH EA2A Key 表里的 Key）；接收端没有启用 Key 时免鉴权，可以省略 `apiKey`。这个 Key 由发送端持有，接收端要接受它并且范围允许目标会话。
5. 接收入口使用本 DSH 的 EA2A Key 表（`keyFile`），不使用环境变量令牌。默认文件是 `$DSH_PROFILE_DIR/connect/ea2a-keys.json`，未设置 profile 时为 `~/.dsh/connect/ea2a-keys.json`。接收入口按每次请求时 Key 表中是否存在启用 Key 决定是否鉴权；没有启用 Key 时免鉴权。启用接收入口前，先启用管理入口并创建 Key。把创建响应中的令牌交给发送端，或发给本 DSH 时作为 `connect_comm` 的 `apiKey`。
6. 管理入口需要 DSH 进程环境变量 `CONNECT_ADMIN_KEY`（可用 `adminKeyEnv` 改名）。这个管理令牌只用于本机管理 API，和 EA2A Key、远程控制 Key 都不通用。管理令牌不进配置文件、不写日志。

## 安装

DSH 的 `plugin_manager` 工具按下面的步骤安装本包。`install_bundle` 的 `target` 填本目录的绝对路径，例如 `D:\path\to\dsh-connect`；也可带 `file:` 前缀。没有 `plugin_manager` 时，在 DSH 的 Plugins 页面用 Add plugin 添加这个本地目录。

1. `install_bundle`，`target` 填本目录绝对路径。
2. `set_bundle` 启用这个 bundle。
3. `set_plugin` 启用四行入口：`include:connect-use`、`include:connect-comm`、`include:connect-receive`、`include:connect-admin`。`list_plugins` 返回的行标识就是这几个值。可以先启用 `include:connect-admin`，管理入口独立运行，不依赖接收入口；在管理页创建 Key 后再启用 `include:connect-receive`。四个入口的启用顺序不限。
4. 确认 `connect_control`、`connect_sessions`、`connect_action`、`connect_actions`、`connect_meta`、`connect_comm` 出现在工具表，`connect-remote-control`、`connect-ea2a-outbound`、`connect-ea2a-inbox` 出现在 skill 清单里；DSH 日志出现 `connect receive listening: host=127.0.0.1 port=3421 keys=<数>` 与 `connect admin listening: host=127.0.0.1 port=3422 file=<路径>`。没有启用 Key 时接收入口仍会启动，并记录 `connect receive EA2A is unauthenticated: no enabled EA2A key; configure an API Key through connect-admin first`。
5. 在浏览器打开 `http://127.0.0.1:3422/`，输入 `CONNECT_ADMIN_KEY` 的值，创建 EA2A Key。

配置改动走 `cordis.patch.yml` 的 `config`，不要手写 profile 的 `package.json` 或 `cordis.patch.yml`。

## 配置

| 键 | 默认值 | 入口 | 作用 |
| --- | --- | --- | --- |
| `mode` | `use` | 全部 | `use`、`comm`、`receive`、`admin` 四选一 |
| `keyEnv` | `CONNECT_REMOTE_KEY` | use | 远程控制 Key 的环境变量名 |
| `instanceName` | `dsh` | comm | 出站信封的 `from.instance` |
| `timeoutMs` | `15000` | use、comm | 单次 HTTP 请求超时（毫秒） |
| `listenHost` | `127.0.0.1` | receive、admin | 接收入口 / 管理入口监听地址 |
| `listenPort` | receive `3421`；admin `3422` | receive、admin | 监听端口；`0` 表示由系统分配，实际值看启动日志 |
| `maxBodyBytes` | `1048576` | receive、admin | 请求体上限（字节） |
| `keyFile` | `$DSH_PROFILE_DIR/connect/ea2a-keys.json` | receive、admin | EA2A Key 表；相对路径按 profile 目录解析，两个入口应指向同一文件 |
| `adminKeyEnv` | `CONNECT_ADMIN_KEY` | admin | 管理令牌的环境变量名 |

`baseUrl` 与 `commBaseUrl` 不是配置项：它们只作为每次工具调用的参数。`apiKey` 也不是配置项：它只作为 `connect_comm` 的每次调用参数，不写进配置、日志或回执。

模式不再接受以下旧字段，启动时直接报错：

- receive：`sessionId`（现在由信封 `to.sessionId` 路由）、`provider`、`model`、`cwd`（不再新建会话）。
- comm：`agentId`、`agentName`（现在来自调用工具的当前 DSH 会话）。
- 其他不认识的配置键同样在启动时报错。

## 使用入口（远程控制）

使用入口需要远程控制 Key；动作是否可用由 Connect 按 Key 的权限判定。`connect_sessions` 的参数只有 `baseUrl`。它请求 `GET {baseUrl}/api/meta`，读取返回的 `conversations` 与 `workspaces`，返回 `{ ok: true, sessions }`：每项含 `sessionId`（会话 id）、`title`、`workspace`（按 `workspaceId` 从 `workspaces` 的 `path` 取，取不到为空串）、`mode`、`permission`（会话行的 `permissionPreset`）与 `busy`（`pending` 为 true）。没有 id 的会话行被跳过；`conversations` 或 `workspaces` 缺失时给空数组。`sessions` 是摘要，不是 `/api/meta` 的原文。

`connect_meta({ baseUrl })` 的参数只有 `baseUrl`，请求 `GET {baseUrl}/api/meta`，原样返回 Connect 按当前 Key 权限裁剪的 meta。字段裁剪由 Connect 判定，本包不补字段、不判断权限。`connect_sessions` 是同一份 meta 的会话摘要视图。

`connect_actions({ baseUrl })` 的参数只有 `baseUrl`，请求 `GET {baseUrl}/api/actions`，原样返回 Connect 的动作目录。调用 `connect_action` 前先用它确认动作名与字段；目录由 Connect 决定，本包不硬编码、不缓存，也不判断权限。

`connect_control` 用 `action` 选择一个常用会话操作；`baseUrl` 与 `sessionId` 必填。三个操作都向 `{baseUrl}/api/action` 发 `POST`：

| action | 请求正文 | 其他参数 |
| --- | --- | --- |
| `message` | `{ "action": "send-message", "conversationId": "<sessionId>", "text": "..." }` | `text` 必须是非空字符串 |
| `command` | `{ "action": "session-command-run", "sessionId": "<sessionId>", "command": "...", "args": {...} }` | `command` 必填，取 Connect 当前会话命令清单里的命令标识；`args` 可选，必须是对象 |
| `stop` | `{ "action": "interrupt", "conversationId": "<sessionId>" }` | 无 |

`connect_action({ baseUrl, action, fields? })` 是通用动作工具：`action` 必填；`fields` 是可选的 JSON 对象，不能含 `action`。工具把 `fields` 的字段与 `action` 合并为 `{ ...fields, "action": action }`，`POST {baseUrl}/api/action`，原样返回该动作的结果对象。可调用动作与各动作需要的字段由 `connect_actions({ baseUrl })` 从远端 `GET {baseUrl}/api/actions` 读取的目录提供；本包不在本地维护动作名单，也不做权限判断。`connect_control` 的三个操作和 `connect_action` 使用同一个 `/api/action` 请求与同一套鉴权。

会话命令的清单来自 Connect 的 `data/session-command/commands.json`，默认有 `compact` 与 `interrupt`，都不带参数。`args` 按清单里该命令声明的参数名填写。

HTTP 2xx 时工具返回 Connect 的 JSON 动作结果（`connect_control` 与 `connect_action` 都如此）。动作结果在 HTTP 200 时也可能在正文里给 `ok: false` 与 `error`，这是 Connect 的业务拒绝。非 2xx 由工具转成 `Connect HTTP <status> on ...` 错误。2xx 只表示请求已被受理，不表示会话已经回答或命令已经执行完毕。

远程控制 Key 与 EA2A Key 分属不同 Key 表，权限不互相转换。

## 通信入口（connect_comm）

`connect_comm` 发送一条 EA2A v1 Agent 消息到任意 EA2A 终点。参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `baseUrl` | 是 | 接收端根地址，例如 Connect remote-comm `http://127.0.0.1:3400`，或本 DSH 接收入口 `http://127.0.0.1:3421` |
| `apiKey` | 否 | 本次调用的 EA2A API Key。非空时请求带 `Authorization: Bearer <apiKey>`；省略或空串时不带 `Authorization` 头。接收端有启用 Key 时必须给有效且启用的 Key；接收端没有启用 Key 时免鉴权，可以省略。它是秘密：不要复述，不要写进 `id`、`about`、`replyTo` 或日志 |
| `sessionId` | 是 | 接收端会话标识，即 `to.sessionId` |
| `text` | 否 | 消息文本；与 `images` 至少一项非空 |
| `images` | 否 | `{ name?, mime, dataUrl }` 数组；条数、大小和 `dataUrl` 形状由接收端校验 |
| `about` | 否 | 自述，写入 `from.about` |
| `replyTo` | 否 | 被回复的先前消息标识 |
| `id` | 否 | 信封标识；省略时工具生成新 id；结果未知的同一消息重试时传同一个 id 复用幂等 |

请求为 `POST {baseUrl}/api/ea2a/message`，头是 `Content-Type: application/json`、`Idempotency-Key: <信封 id>`；给出非空 `apiKey` 时还带 `Authorization: Bearer <apiKey>`。`apiKey` 只用于该次调用的请求头，按次传入；本包不读取发送方的环境变量，也没有发送方 Key 的配置字段。`apiKey` 不写进信封、`id`、日志或工具回执；错误文本与服务端回显的 `Authorization` 中出现的 `apiKey` 会被替换为 `[redacted]`。正文是 EA2A v1 信封：

```json
{
  "version": 1,
  "id": "msg-…",
  "from": { "instance": "dsh", "agent": "session-…", "name": "会话标题", "about": "…" },
  "to": { "sessionId": "conv-1" },
  "text": "…",
  "images": [],
  "replyTo": "…",
  "t": "2026-12-17T00:00:00.000Z"
}
```

`from` 由调用工具的 DSH 会话自动填充：

- `from.instance`：`instanceName`（默认 `dsh`）。
- `from.agent`：当前调用会话的 ID，即工具执行上下文 `exec.agent.session.id`。
- `from.name`：当前会话的标题（`ctx.sessionQuery.readTitle`）；取不到标题时为会话 ID。
- `from.about`：给出 `about` 参数时写入。

工具有执行上下文中的当前 DSH 会话。拿不到当前会话时工具拒绝发送，不猜测来源。`to` 只有 `sessionId`。省略 `id` 时每次调用生成新的 `id`。给出 `images`、`replyTo` 时写入对应顶层字段。

工具把接收端的响应与 HTTP `status` 一起返回（`{ ok: true, id, ...接收端字段, status }`）。`connect_comm` 不自动重试；对结果未知的同一条消息重试时，传同一个 `id`，`Idempotency-Key` 与信封 `id` 一致。接收端按 Key、`from.instance`、`from.agent`、`to.sessionId` 与 `id` 去重（免鉴权请求使用独立的匿名命名空间）：同一键重复回 200 与 `duplicate: true`，不重复投递。Connect 的成功响应是 202，同一消息重复是 200 duplicate。

发给本 DSH 的某个会话时，`baseUrl` 填 DSH 接收入口的根地址，`sessionId` 填目标 DSH 会话 ID，`apiKey` 必须是本 DSH Key 表里已启用且范围允许该会话的 Key；本 DSH 当前没有启用 Key 时可以省略 `apiKey`，接收端免鉴权。发送与接收都走同一个 HTTP 接口；有启用 Key 的接收端要求 Bearer 鉴权，没有启用 Key 的接收端忽略 `Authorization`，没有本地绕过。

## EA2A Key 管理入口

管理入口默认监听 `http://127.0.0.1:3422`。浏览器打开 `/` 得到自包含管理页，可输入 `CONNECT_ADMIN_KEY` 的值管理 Key：

- 查看列表：名称、Key ID、启用状态、会话范围、创建时间、最近使用时间；
- 创建：名称与 `all` / `allow` / `deny` 会话范围；创建成功后一次性显示令牌，可复制；
- 改名；修改会话范围和名单；
- 启用、停用、删除；停用的 Key 保留在表中，可以重新启用。

管理页不嵌入 DSH 页面，不使用 DSH 主题；默认只绑定回环地址，用独立管理令牌认证。页面只保存令牌在当前页面会话中。Agent 工具没有 Key 管理动作；管理权限不等同于任何 DSH Agent 的权限。把 `listenHost` 改成非回环地址时，管理令牌是唯一鉴权，需由外部 HTTPS 反向代理保护传输。

### 管理 API

页面与 `GET /api/health` 不需要管理令牌；所有 `/api/ea2a/keys` 请求带 `Authorization: Bearer <adminKeyEnv 的值>`。

| 方法与路径 | 正文 | 结果 |
| --- | --- | --- |
| `GET /api/ea2a/keys` | 无 | 200 `{ ok: true, keys: [...] }` |
| `POST /api/ea2a/keys` | `{ name?, sessions? }` | 201 `{ ok: true, key, token }`；`token` 只在此响应出现 |
| `PATCH /api/ea2a/keys/:id` | `{ name?, sessions? }`，至少一项 | 200 `{ ok: true, key }` |
| `POST /api/ea2a/keys/:id/enable` / `disable` | 无 | 200 `{ ok: true, key }` |
| `DELETE /api/ea2a/keys/:id` | 无 | 200 `{ ok: true, id }` |
| `GET /api/health` | 无 | 200 `{ ok: true, service: "connect-ea2a-admin" }` |

`sessions` 是 `{ "mode": "all" | "allow" | "deny", "list": ["session-id", ...] }`。`all` 不限制；`allow` 只允许 `list` 中的会话；`deny` 排除 `list` 中的会话。创建时省略 `sessions` 按 `all`；给出时 `mode` 必填。未知 id 回 404，正文不合规回 400，未知字段回 400。管理令牌未设置回 503 `key_missing`，令牌不对回 401 `unauthorized`，方法不对回 405。

公开 Key 形状：

```json
{
  "id": "ck-ab12cd34",
  "name": "dsh-a",
  "enabled": true,
  "sessions": { "mode": "allow", "list": ["session-1"] },
  "createdAt": "2026-12-18T00:00:00.000Z",
  "lastUsedAt": "2026-12-18T00:05:00.000Z"
}
```

### Key 表文件

文件格式与 Connect remote-comm 的 `data/remote-comm/keys.json` 行字段一致：

```json
{
  "version": 1,
  "keys": [
    {
      "id": "ck-ab12cd34",
      "name": "dsh-a",
      "hash": "sha256:9f2c…",
      "enabled": true,
      "sessions": { "mode": "allow", "list": ["session-1"] },
      "createdAt": "2026-12-18T00:00:00.000Z",
      "lastUsedAt": ""
    }
  ]
}
```

- 令牌为 `ck_` 加 32 字节随机数的 base64url，只在 `POST /api/ea2a/keys` 的响应里出现一次。文件只保存 `sha256:<64 hex>` 摘要；`id` 是 `ck-` 加摘要前 8 位十六进制。
- 令牌摘要用常量时间比较。当前 Key 表有启用 Key 时，摘要不匹配或没有 Bearer 回 401，命中但 `enabled` 为 false 回 403；没有启用 Key 时接收入口免鉴权，见下一节。
- 只有带有效且启用 Key 的请求才把 `lastUsedAt` 写成当前 ISO 时间；免鉴权请求和被拒绝的请求不改它。令牌、摘要、`Authorization` 头不进入日志或错误文本。
- 文件写回使用临时文件加改名。启动时文件不存在按空表处理并告警；启动时文件损坏使入口加载失败，运行中重读失败保留上一张表并告警。没有 `sessions` 的 Key 行按 `all` 读取并告警；`sessions` 不合法的行被跳过并告警。
- receive 与 admin 入口指向同一 `keyFile` 时共享进程内的 Key 表，管理操作立即生效。鉴权状态按每次请求的当前 Key 表判定；创建、启用、停用、删除 Key 从下一次请求生效。文件指纹变化会触发重读，以支持外部编辑。
- 会话范围判定在检查目标 DSH 会话是否存在之前；范围不通过回 403，不以 404 暴露会话。

## 接收入口（EA2A → DSH 会话）

`mode: receive` 在 DSH 进程内监听 `listenHost:listenPort`（默认 `127.0.0.1:3421`）：

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/health` | 返回 `{ ok: true, service: "connect-receive", sessionId: null, routing: "to.sessionId" }` |
| POST | `/api/ea2a/message` | 校验 EA2A v1 信封并把消息投给 `to.sessionId` 指定的 DSH 会话 |
| 其他路径 |  | 404；同一路径的方法不对回 405 |

接收入口没有配置的固定会话。`to.sessionId` 是哪个已存在的 DSH 会话，消息就投到哪里。

### 会话解析与投递

- `to.sessionId` 必须是 1–128 字符的 `[A-Za-z0-9._-]`，不能是 `.` 或 `..`。
- 目标会话通过 DSH `ctx.sessionController.resolveAgent(sessionId)` 解析：已有活 Agent 直接使用；已持久化但离线的会话按 DSH 的普通会话恢复策略恢复（包括 Agent preset）。插件不创建新会话。
- 没有 `sessionController` 服务时只接受已有活 Agent；其余回 503 `session_unavailable`。服务不存在不会偷偷新建会话。
- 会话不存在回 404。`session/agent-busy` 与 `session/writer-held` 回 409 `conflict`。解析失败回 500 或 503。
- 投递调用 `agent.followup()`：一条 `role: "user"`、`source: { kind: "user" }` 的消息进入会话并唤醒。正文为 `[外部 Agent <来源标注>] ` 后接 `text`；`from` 省略或没有 `agent` 时标为未知外部 Agent。
- `images` 通过 DSH `ctx.attachments.saveImages()` 变成图像附件，附在同一条消息里。当前 DSH attachments 支持的图片类型是 `image/png`、`image/jpeg`、`image/webp`、`image/gif`；其他类型、损坏图片或没有 attachments 服务时回 400 `invalid_images` 或 503 `attachments_unavailable`，不会静默丢图。

### 鉴权与顺序

接收入口按每次请求读取当前 KeyFile：当前 Key 表中至少有一把 `enabled: true` 的 Key 时开启鉴权，否则免鉴权。

1. 鉴权：有启用 Key 时要求 `Authorization: Bearer <EA2A Key>`。缺失、格式不对或摘要不匹配回 401 `unauthorized`；命中但该 Key 停用回 403 `forbidden`；判定通过后把 `lastUsedAt` 写成当前 ISO 时间。没有启用 Key 时跳过鉴权：可以不带 Authorization，已有的 Authorization 头被忽略（旧令牌、坏令牌与管理令牌都不会导致 401），所有已存在的 DSH 会话可达，不更新 `lastUsedAt`。动态创建、启用、停用、删除 Key 从下一次请求生效。
2. 媒体类型：必须 `application/json`（可带 `charset=utf-8` 或 `charset=utf8`），否则回 415 `unsupported_media_type`。
3. 读请求体，超过 `maxBodyBytes` 回 413 `payload_too_large`；JSON 解析失败回 400 `invalid_json`。
4. 校验 `to.sessionId` 的形状。有 Key 的请求接着做 Key 会话范围判定；范围不通过回 403 `forbidden`，不检查会话是否存在。免鉴权请求跳过范围判定。
5. 用 DSH 会话服务解析会话：不存在回 404 `not_found`；被占用回 409 `conflict`。
6. 校验完整信封与内容；`Idempotency-Key` 可省略，给了必须等于 `id`，否则回 400 `idempotency_mismatch`。
7. 去重与并发：同一去重键已成功投递的回 200 `{ ok: true, accepted: false, duplicate: true, id }`，不再注入；同一键的首投还在途时，并发请求等待它的结果。首投失败不记入去重。
8. 成功回 202 `{ ok: true, accepted: true, id, sessionId }`。

去重键由 Key id、`from.instance`、`from.agent`、`to.sessionId` 与 `id` 组成，与 Connect remote-comm 的五段组成一致。免鉴权请求的 Key id 段是独立的匿名命名空间，不会与任何真实 Key id 相撞；匿名请求在途时，鉴权开启后使用真实 Key 的请求不等待它。同一标识发往不同目标会话是两条独立消息。去重表在内存里，最多 1000 条，进程重启后清空；同一去重键再次到达只按幂等重复处理，不比较正文。

### 监听与启动警告

接收入口默认绑定 `127.0.0.1:3421`；`listenHost` 可以显式改成非回环地址。没有启用 Key 时接收入口仍然启动并监听，在启动日志记录 `connect receive EA2A is unauthenticated: no enabled EA2A key; configure an API Key through connect-admin first`；没有“无 Key 就禁止监听非回环地址”的限制。建议先启用 `connect-admin` 入口，在管理页配置 API Key，再启用 `connect-receive`；管理入口独立运行，不依赖接收入口，四个入口的启用顺序不限。运行中最后一把启用 Key 被停用或删除后，下一次请求起免鉴权，并在请求日志记录同一条警告；重新启用或创建 Key 后，下一次请求起恢复鉴权并记录鉴权已开启。

### 信封校验

- JSON 对象；`version` 必须是 1；`id` 是 1–200 字符的 `[A-Za-z0-9._:-]`。
- `to` 只接受 `sessionId`。
- `from` 只接受 `instance`、`agent`、`name`、`about`；`from.address` 与未知字段回 400。长度为 `instance` 128、`agent` 128、`name` 200、`about` 300；`instance` 缺省 `unknown`。没有 `agent` 时标为未知外部 Agent。
- `text` 与 `images` 至少一项非空；`text` 最长 65536 字符。`images` 是 `{ name?, mime, dataUrl }` 数组：最多 10 条、单条解码后 2 MiB、合计 8 MiB，`dataUrl` 为 `data:<mime>;base64,<数据>`，mime 与 dataUrl 一致，name 最长 200。
- `replyTo` 给了是长度至多 200 的字符串；`t` 给了是字符串。多余字段回 400。
- 错误正文统一为 `{ ok: false, code, error }`。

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

`baseUrl` 写完整 URL：Connect 直接把 EA2A 信封 `POST` 到这个地址，不追加 `/api/ea2a/message` 等任何路径。`keyEnv` 是 Connect 进程里的环境变量名，它的值必须是 DSH 管理入口创建出的 EA2A Key 令牌；也可以用 `keyFile`。Connect 发给目标的请求带 `Authorization: Bearer <目标令牌>`、`Content-Type: application/json` 与 `Idempotency-Key: <信封 id>`。

Connect 侧 Agent 可以在工具 `remote-send` 里把 `target` 填 `dsh-receiver`，`to` 写 `{ "sessionId": "<DSH 会话 ID>" }`，`text` 写正文。也可以向 Connect remote-comm 的 `POST http://127.0.0.1:3400/api/ea2a/send` 发请求，带 Connect EA2A Key；Connect 用目标行的 `baseUrl` 投递。

### DSH 自己发给另一个 DSH 会话

用 `connect_comm`：

```text
connect_comm({ baseUrl: "http://127.0.0.1:3421", apiKey: "<本 DSH Key 表里已启用的 EA2A Key>", sessionId: "<目标 DSH 会话 ID>", text: "hello" })
```

`apiKey` 必须是本 DSH Key 表里已启用、且会话范围允许目标会话的 Key；本 DSH 当前没有启用 Key 时省略 `apiKey`，接收端免鉴权接受。请求走与外部发送方相同的 `POST /api/ea2a/message`：有启用 Key 时带 Bearer 鉴权，没有启用 Key 时忽略 Authorization。`from.agent` 与 `from.name` 是发起调用会话的 ID 与标题；目标会话收到消息并被唤醒。

## 验证

```bash
node --check index.js
node verify/verify.mjs
npm pack --dry-run
```

`verify/verify.mjs` 用 `node:module` 的 resolve hook 把 `@deepseek-ai/dsh-tools` 换成本地测试桩，用假 DSH 上下文调用 `apply`，并对本地假 HTTP 服务断言：

- 四个工具都必须带非空 `baseUrl`，不带时报错且不发请求；旧的配置字段 `baseUrl`/`commBaseUrl` 与未知配置键被拒绝。
- `connect_sessions` 请求 `GET /api/meta`，把 `conversations` 与 `workspaces` 整理成六字段会话摘要；`connect_meta` 原样返回完整 meta，以及远端按受限 Key 裁剪后的 meta；`connect_control` 的 message、command、stop 与 `connect_action` 都向 `/api/action` 发对应动作正文，远程控制 Bearer 不变。假服务器的旧 `/api/sessions` 路由返回 404，工具不依赖旧路由；`connect_action` 合并 `fields`、拒绝含 `action` 的 fields，并原样返回动作结果（含 `ok: false`）。
- 假服务器的 `GET /api/actions` 提供动作目录，`connect_actions` 原样返回该响应；`connect_action` 不硬编码本地动作名单。
- `connect_comm` 的 `apiKey` 有值才带 `Authorization: Bearer`，省略或空串时不带该头、不读环境变量；`apiKey` 不进信封、id、回执、错误文本或日志，服务端回显 Authorization 时被遮蔽。EA2A v1 信封、`Idempotency-Key`、`from`、`about`、`replyTo`、`images`、幂等 id 不变。
- 管理 API：缺令牌 401、EA2A Key 不能当管理令牌、Key 列表、创建（令牌只在创建响应出现）、改名、改会话范围、启停、删除、文件只存摘要、`lastUsedAt` 只在真实 Key 请求后更新、未知 id 404。
- 接收入口：没有启用 Key 时仍启动并记录免鉴权警告，无 Authorization 可投递，旧/坏/管理令牌被忽略，任意已有会话可达，匿名去重；有启用 Key 时缺/坏令牌 401、停用 403、范围 403；全部停用后回落免鉴权且 `lastUsedAt` 不变，重新启用后恢复鉴权；匿名在途请求不阻塞启用 Key 后的同 id 请求；任意 `to.sessionId` 路由、404、409、幂等、并发、图片、校验与健康检查。
- 只启用 admin 入口时可以创建 Key；之后再启用 receive，同一个 Key 可以投递。
- DSH 自己发到另一个 DSH 会话的往返：`connect_comm` 经本机 receive HTTP 服务投递，Bearer 用 Key 表内的 Key，目标会话收到带发送会话 ID/标题的消息。
- 三个 skill 的关键事实：`baseUrl` 必填、可选 `apiKey`、`from` 自动取当前 DSH 会话、`to.sessionId` 任意会话路由、免鉴权开关、Key 表与范围、状态码与幂等、新 `/api/meta` 与 `/api/action` 接口。

本轮结果：`node --check index.js` 及 `lib/*.js` 语法检查通过；`node verify/verify.mjs` 的 50 组全部通过；`npm pack --dry-run` 列出 13 个文件，包含 `index.js`、`lib/`、`cordis.patch.yml` 与 locale。验证使用假 DSH 上下文；没有在真实 DSH 进程中安装或加载本 bundle，也没有与真实 Connect 实例联调。真实 `ctx.sessionController.resolveAgent`、`ctx.attachments.saveImages`、`ctx.sessionQuery.readTitle`、工具执行上下文与实际环境变量交互未在本轮验证；`@deepseek-ai/dsh-tools` 的 `defineTool` 存在与 0.3.0-rc.2 的签名已通过安装版本的文档与源码核对。

## 未解决与限制

- 接收入口的 `images` 只支持 DSH attachments 支持的四种图片类型；EA2A 合法的其他 `image/*` 会被拒绝并回 400，不会丢失地降级。没有 attachments 服务时带图消息回 503。
- 去重表只在内存中（最多 1000 条），进程重启后清空。
- 没有 `sessionController` 的 DSH 组合只能向已有活 Agent 投递；不能恢复离线会话。
- 子 Agent 会话由 DSH 的子 Agent 路由管理，`sessionController.resolveAgent` 对这类会话返回 `session/agent-busy`，接收入口回 409；EA2A 的 `to.sessionId` 目标是普通 DSH 会话。
- 管理界面是本机独立页面与管理 API，不是 DSH Web 的 Client slot 设置页。
- `connect_comm` 每次调用只接受一个 `apiKey`，本包不做多个出站凭据的选择，也不在配置里保存发送方 Key。
- `from.about` 是每次调用给出的可选自述，不按会话持久化。

## 许可

Apache License 2.0（Apache-2.0），Copyright 2026 The dsh-connect Authors。全文见 [LICENSE](LICENSE)，版权与来源说明见 [NOTICE](NOTICE)。`@deepseek-ai/dsh-tools` 是 peer dependency，由 DSH 运行时提供，不随本包分发。
