# 双端调度实现

界面源于 2026-09-18 的 AnyRouter 公开前端，当前增加服务端调度和持续保活，使用同一个任务表单与状态结构。

## 执行链路

```mermaid
flowchart LR
  UI[统一页面] --> Store[AppStore]
  Store --> Browser[LiveTaskEngine]
  Browser -->|HTTP / SSE| API[模型服务]
  Store -->|同源任务 API| Node[Node 本地服务]
  Node --> Keys[服务器 Key 数据库]
  Node --> Server[ServerTaskEngine]
  Server -->|HTTP / SSE| API
  Browser --> Notice[持久化通知队列]
  Server --> Notice
  Notice --> Telegram[Telegram Bot API]
  Notice --> ServerChan[Server 酱 API]
  Notice --> ShowDoc[ShowDoc 推送 API]
```

AppStore 合并两端任务。ID 与 scheduler 标识执行者，操作路由到拥有该任务的一端。筛选不转移或暂停任务；双端创建产生两个独立任务和会话。

| 模块 | 职责 |
| --- | --- |
| src/core/store.ts | Key、默认设置、任务合并和操作路由 |
| src/core/api-client.ts | 同源 Cookie 请求与登录失效处理 |
| src/components/login-screen.ts | 管理密码登录页 |
| src/core/task-config.ts | 浏览器引擎与服务端共用的任务验证 |
| src/live/live-task-engine.ts | 两端共用的探活轮次、并发流、保活和通知；`runLane` 处理单个 HTTP / SSE 请求 |
| src/live/server-task-engine.ts | 服务端调度：重启恢复、8 个轮次上限、Key 池状态机 |
| src/live/server-task-client.ts | 浏览器访问服务端任务接口和状态同步 |
| src/live/request-builders.ts | 共用 GPT / Claude 请求构造 |
| server.mjs | 登录会话、Key 与任务持久化、静态文件、服务端任务接口和通知队列 |
| src/components/accounts-page.ts | 账号表单、手动调度、余额与执行状态轮询 |
| checkin-service.mjs | 签到账号持久化、北京时间日程、排队、重启补跑 |
| checkin-browser.mjs | 独立浏览器会话登录、签到和余额查询 |

服务端普通任务直接运行 `LiveTaskEngine`，与浏览器端是同一份代码；`ServerTaskEngine` 只增加服务端特有的恢复、限流和 Key 池。

构建时将验证、URL 规范化、鉴权和 `ServerTaskEngine` 输出至 `dist/server-core.mjs`，由 `server.mjs` 加载。两端每次请求都用同一份构造函数生成 GPT / Claude 请求体和工具定义。

## 账号签到接口与执行

账号接口复用站点登录、Host / Origin 检查，返回对象省略密码，以 `hasPassword` 表示是否保存。所有密码操作只发生在服务端；账号不会写入浏览器存储。数据位于同一 SQLite 的 `checkin_accounts(id, payload)` 表，不与模型任务共用调度名额。

| 接口 | 输入 / 结果 |
| --- | --- |
| `GET /api/accounts` | 账号列表、最近签到、余额快照、最近操作及下次自动时间 |
| `POST /api/accounts` | `name`、`username`、`password`、`baseUrl`（默认 `https://anyrouter.top`）、`autoCheckin`（默认 true）、`checkinTime`（默认 `08:00`）；返回 201，开启自动签到时立即入队 |
| `PATCH /api/accounts/:id` | 修改上述配置；密码空字符串或省略保留原值。重复站点与用户名拒绝保存 |
| `DELETE /api/accounts/:id` | 删除账号与保存的凭据；执行或排队期间返回 409 |
| `POST /api/accounts/:id/checkin` | JSON `{}`；签到并刷新余额，立即返回 202，通过列表查看结果 |
| `POST /api/accounts/:id/balance` | JSON `{}`；仅读取余额，立即返回 202，不修改签到状态或日程 |

`lastRun.status` 为 `queued / running / success / error / verification / partial`，`trigger` 为 `auto / manual`。`lastCheckin` 单独保留签到结果。`balance` 包含原始 `quota`、可选 `usedQuota`、USD `balance` / `used` 及成功读取时的 `at`；查询失败不修改该快照。

自动任务按 UTC+8 每日运行；新建或重新启用时立即执行。成功的当天不再定时重复签到，失败安排下一个每日时点。到期时间与配置持久化，启动时补跑到期任务；关闭自动签到仍允许手动调度。队列最多并行两个浏览器，每个账号只能排队或执行一个操作，3 分钟总时限中断该会话。

浏览器由 `playwright-core` 驱动系统 Chrome / Chromium / Edge。通过 `/sign-in` 的站点表单登录，监听 `/api/user/login` 响应，使用返回的临时 token、用户 ID 与浏览器 Cookie 在同源执行 `GET /api/user/checkin?month=YYYY-MM`、必要的 `POST /api/user/checkin` 和 `GET /api/user/self`。`success` 为明确布尔值时优先使用；仅其缺失时允许签到响应数字 `ret: 1` 或 `code: 0` 确认成功。令牌在会话结束时尝试通过 `/api/user/auth/logout` 撤销，所有路径最终关闭浏览器。

表单与业务请求限定配置的站点 Origin，API fetch 拒绝重定向。错误文案不直接回显站点响应或浏览器异常，以免包含密码或令牌。人机验证、二次验证与站点安全策略拦截会直接停止本次操作。实现参考 [new_checkin](https://github.com/githubliangliang/new_checkin) 的 AnyRouter 流程；不包含第三方站点适配。

## 请求与调度

接口为 `/v1/models`、`/v1/responses`、`/v1/messages?beta=true`。Base URL 支持服务根地址或 `/v1`，拒绝用户名密码、查询参数及具体接口地址。

服务端以 `node --use-env-proxy` 启动，鉴权、模型请求和通知投递统一读取 HTTP_PROXY、HTTPS_PROXY 和 NO_PROXY，代理通过 CONNECT 隧道转发；Windows 系统代理设置需要写成环境变量。模型请求保留连接取消及首事件超时控制。

服务端不跟随上游重定向：出站请求统一以 `redirect: 'manual'` 发出（`server.mjs` 的 `noRedirectFetch`），3xx 直接按失败上报并在错误里给出目标地址。跟随重定向时只会剥离 `Authorization`，`x-api-key` 和会话头会随请求转发到目标域名，密钥因此不能跟随重定向。浏览器端遵守 CORS，由浏览器按同一规则处理。

GPT 头部与请求体见 `codex-contract.ts`，Claude 请求及 26 个工具定义见 `claude-contract.ts` 与 `contracts/claude-code-2.1.231-tools.json`。工具定义仅作为协议数据发送，不在本机执行。

每个任务保持一个 sessionId：GPT 用于 `Session-Id`、`Thread-Id`、`X-Client-Request-Id`、client_metadata、installation_id 和 prompt_cache_key，Claude 用于 `x-claude-code-session-id` 和 metadata.user_id（device_id 由它派生）。暂停、继续、保活、服务重启均保留会话。普通任务可在 `config.sessionId` 指定 UUID（如 `codex resume` 后面的 ID，大小写不限，保存为小写）；指定的会话随配置保存，重新开始沿用，双端创建时两个任务共用。未指定时随机生成，重新开始换新会话。只发送会话 ID，不发送原会话的历史消息。

成功判定统一为 GPT `response.created` / `response.in_progress`、Claude `message_start`；HTTP 200 本身不足以确认成功。

```text
探活：running → requesting → waiting → requesting
成功：requesting → accepted-streaming → keepalive → requesting
保活失败：requesting → waiting → 重新探活
关闭保活：accepted-streaming → accepted-completed / accepted-stream-interrupted
暂停：paused；其他终态：exhausted / cancelled
```

healthy 保存最近轮次是否成功；attemptsMade 是累计实际请求数，probeAttempts 是当前探活预算消耗，successes 是成功轮次。

收到成功事件立即更新为 accepted-streaming，无需等待流结束。SSE 未指定事件名或使用默认的 `event: message` 时，以 JSON 的 `type` 判断成功，与浏览器端一致。

| 参数 | 默认 | 范围 / 语义 |
| --- | --- | --- |
| maxAttempts | 300 | 正整数，不设固定最大值；成功后重置探活预算 |
| concurrency | 1 | 正整数，不设固定最大值；仅用于探活，保活单请求 |
| intervalSeconds | 2 | 0.5–3600 秒 |
| timeoutSeconds | 120 | 30–600 秒，等待成功首事件 |
| keepalive | true | 成功后持续保活 |
| keepaliveMinSeconds / keepaliveMaxSeconds | 60 / 90 | 0.5–86400 秒，最短不得大于最长 |

保活间隔按发送时间计算，前一轮未结束时不积累补发。失败后等待配置间隔与 Retry-After 中较晚的时间。探活按 min(并发数, 剩余预算) 发送，首个成功者中断其他流。

服务端最多同时执行 8 个轮次（`MAX_SERVER_ROUNDS`），未返回的物理请求仍占用位置；超出时任务按先后排队，空出位置立即开始。最多保存 128 个任务。暂停、取消、删除中断已建立的连接，轮次版本阻止旧结果更改后续状态。浏览器端没有轮次上限。

### 单 Key 换会话保活任务

配置使用 `SessionRotateTaskConfig`（`rotateSession: true`，`keepalive` 固定为 `true`，不接受 `maxAttempts`，可选 `sessionId` 作为首次挤入会话，可选 `recoverySeconds` 默认 15 秒），浏览器与服务端共用 `LiveTaskEngine` 状态机。任务记录携带 `rotation: {phase, rotations, recoveryDeadline?, retryAfterAt?, notifiedSessionId?}`，阶段为 `squeezing / keeping / recovering`。

保活请求失败或已确认成功的响应流异常中断时进入 `recovering`，以首次异常时刻锚定 `recoveryDeadline`（后续失败或 `retryNow` 不延长截止时间）；恢复截止计时器、轮次入口和流事件均优先检查截止点。到期中断旧连接、递增轮次版本、生成新 `sessionId` 并进入 `squeezing` 持续重试。同一会话短期恢复遵守 300 秒通知冷却；切换新 `sessionId` 后首次挤入立即入队通知，通知正文携带最新 `会话 ID`。服务端重启时，`keeping` 进入新的恢复验证期，`recovering` 沿用已保存的绝对截止时间。

### 服务端 Key 池

池配置与普通任务配置明确区分：池传 `keyIds: string[]`，至少两个不同 Key；不接受 `keyId`、`baseUrl`、`maxAttempts` 或 `sessionId`，`keepalive` 固定为 `true`。其余模型、提示词、时间、每 Key 并发及通知字段共用验证。创建时按成员读取服务器 Key 的服务地址，每个成员生成独立会话；请求发出时按 Key ID 读取凭据。拒绝不同记录引用相同凭据或未通过鉴权的成员。

公开任务包含 `pool: {phase, activeKeyId?, recoveryDeadline?, races, members}`；阶段为 `racing / keeping / recovering`，成员包含 Key ID、别名、尾号、地址、会话、计数和最近错误，不包含请求头或凭据。任务概要仍省略流摘要和事件；成员详情可直接随概要显示。

一个池占一个轮次位置，成员并发在池内展开。等待重试时释放位置，尚未结束的物理请求保持占位；恢复期（任务配置 `recoverySeconds`，默认 15 秒）到期时可在原池位置启动新竞争，不等待旧连接收尾。

Node 单线程处理流事件，首个成功事件确认唯一胜者并同步取消其他成员。成员每轮有独立请求集合，失败只影响对应成员；永久错误停用该成员。池内部轮次版本阻止旧事件更改胜者，被取消的请求结束后仍会清理连接和占位。正常保活只有一个请求，恢复阶段只有原成员按配置并发重新探活。

首次失败／异常断流确定恢复截止点，后续失败或立即请求不重置。截止计时器、调度 tick 和每个流事件都先检查截止点，同一时刻截止优先。到期清除旧保活资格并全池竞争；每成员 `Retry-After` 保留，未到时间的成员等待到期再参与。

池及成员作为同一条任务记录保存。重启时全池竞争继续；保活状态先由原成员进入新的恢复验证期；已在恢复期则沿用原绝对截止时间，停机时间计入。暂停和终态不启动。每个成员的会话在保活、竞争和重启后保持不变，重新开始任务生成新会话。

单流限制 2 MiB、摘要 8 KiB、事件 200 条；空闲上限 60 秒、总时限 10 分钟。无效 Key、模型和额度错误停止任务；HTTP 408/409/425/429/500/502/503/504/529 可重试。

## 登录与 Key 接口

服务默认监听 127.0.0.1。远程部署显式配置监听地址、站点 Origin 和管理密码，校验 Host / Origin。页面和资源公开，业务 API 要求登录；本机未配置密码时可直接访问。管理密码使用恒定时间摘要比较，同一来源在一分钟内连续失败 5 次后返回 429。站点为明文 HTTP 或密码短于 12 位时启动打印警告。

页面 CSP 只允许本站脚本（主题脚本独立为 `/assets/theme.js`，不再使用 inline script），样式仍允许行内 `style`；静态与 JSON 响应统一带 `X-Content-Type-Options: nosniff`，页面另带 `Referrer-Policy: same-origin`。通知标题与正文里的控制字符会被替换为空格，任务名无法伪造额外行。

登录后颁发随机 Cookie，包含 HttpOnly、SameSite=Strict、Path=/ 和 7 天有效期；配置 HTTPS Origin 时增加 Secure。服务端内存只保存令牌摘要与过期时间，退出会撤销对应会话，服务重启后需要重新登录。不再支持 HTTP Basic。服务端任务在进程内直接写入通知队列，通知接口没有免登录入口。

| 接口 | 输入 / 结果 |
| --- | --- |
| GET /api/auth/session | {authenticated, passwordRequired} |
| POST /api/auth/login | {password}，校验后设置登录 Cookie |
| POST /api/auth/logout | 撤销当前会话并清除 Cookie |
| GET /api/keys | 已登录客户端共享的 KeyRecord 列表 |
| POST /api/keys | {alias, value, baseUrl}；迁移时可带原 id、鉴权结果和模型缓存，同 ID 不覆盖已存凭据 |
| PATCH /api/keys/{id} | {baseUrl} 修改地址并清空模型缓存；或 {expectedBaseUrl, auth: AuthResult} 保存鉴权结果 |
| DELETE /api/keys/{id} | 取消关联的服务端普通任务及整个关联池，并删除 Key |

Key 存在 `data/notifications.sqlite` 的 `api_keys` 表，沿用服务器受限数据目录。Key 原文只对已登录的管理界面开放，供浏览器直接请求模型服务；前端不再持久化 Key。Key 管理、任务卡片、任务详情和池成员列表都按原文显示 Key，任务记录本身只保存 Key ID，通知只携带尾号。首次进入工作区时导入当前浏览器 Key，保留 ID；全部写入成功才清除原副本，重复导入按 ID 去重。地址变更后拒绝保存基于旧地址的鉴权结果。列表在工作区加载、进入 Key / 新建任务页面及手动刷新时读取。

## 服务端任务接口

| 接口 | 输入 / 结果 |
| --- | --- |
| GET /api/health | 无需认证；返回 `{ok}`，服务关闭中返回 503 |
| POST /api/models | {keyId}，从服务器读取 Key 和地址，由服务端鉴权并读取模型，返回 AuthResult |
| GET /api/tasks | 任务概要，events 与 responseSummary 为空；不返回模型 Key、ShowDoc 推送 URL、Bot Token 或 SendKey |
| GET /api/tasks?detail={id} | 仅指定任务携带事件和响应摘要 |
| POST /api/tasks | {config: TaskConfig 或 PoolTaskConfig}，按 keyId 或 keyIds 读取服务器凭据和地址，创建普通任务或池 |
| POST /api/tasks/{id}/pause | 暂停 |
| POST /api/tasks/{id}/resume | 继续 |
| POST /api/tasks/{id}/retryNow | 跳过等待，立即请求 |
| POST /api/tasks/{id}/cancel | 取消 |
| POST /api/tasks/{id}/restart | 用服务端保存的配置和当前 Key 创建新任务，不向页面暴露 Key；Key 已删除时返回 404 |
| DELETE /api/tasks/{id} | 停止并删除任务记录 |

前端约每 1.5 秒同步服务端状态，打开抽屉立即读取该任务详情，关闭后恢复概要同步。旧读取不能覆盖更新后的操作结果。关闭页面仅停止同步，不发送任务停止命令。浏览器任务直接请求模型服务，遵守 CORS 规则。

静态资源与 1 KB 以上的 JSON 响应在客户端接受 gzip 时压缩传输，小响应保持原样。

## 保存与恢复

浏览器使用 anyrouter-console: localStorage 保存任务、默认设置和主题。普通流事件按 250 ms 合并保存，关键状态即时保存；离开页面时刷新待写状态。活动任务刷新后暂停；已成功的一次性流中断后保持终态。

服务端任务保存在 `data/notifications.sqlite` 的 `tasks` 表，与 Key、通知共用一个 WAL 连接。状态变化后最多 1 秒合并写入一次，只写有变化的任务；退出时先停止请求再写入全部状态。任务只保存 Key ID，不保存凭据副本，上游错误或流内容中回显的 Key 替换为 `[redacted]`。数据目录权限 700、数据库权限 600。重启恢复启用任务，暂停和终态不自动启动；已确认成功的一次性任务不重复请求。

## 通知与验证

两端向 POST /api/notifications 提交成功摘要，以“任务 ID:成功时间”去重；GET /api/notifications/{id} 返回回执。首次成功或失败后恢复成功时通知，持续成功不重复发送，冷却 300 秒。

通知保存于 `data/notifications.sqlite`，状态 queued / retrying / sent / dead；内存只保存未完成通知，最多并行投递 4 条。每条最多尝试 5 次，遵守 Telegram retry_after 或 ShowDoc / Server 酱 HTTP Retry-After，否则按 2/4/8/16 秒退避。永久错误停止重试。结束后清除 ShowDoc 推送 URL、Bot Token、Chat ID、SendKey；历史回执按主键读取。两端引擎按同一方式轮询回执并更新任务状态。

通知表单默认选择 ShowDoc，切换方式只显示相应参数，隐藏字段禁用并从提交内容中排除。ShowDoc 配置字段为 `showdocPushUrl`，通知队列输入字段为 `showdocUrl`；仅接受官方 `https://push.showdoc.com.cn/server/api/push/<推送密钥>` 地址。按 [ShowDoc 官方推送服务](https://push.showdoc.com.cn/)的调用方式，以表单 POST `title / content`；HTTP 成功且 `error_code === 0` 才标记 sent，业务错误读取 `error_message`。推送 URL 与其中的密钥参与日志脱敏。

Server 酱请求与官方 serverchan-sdk 1.0.6 的 sc_send 协议一致：SCT 使用 `https://sctapi.ftqq.com/{sendkey}.send`；sctp 使用 `https://{uid}.push.ft07.com/send/{sendkey}.send`。Node 直接 POST JSON `title / desp / tags`，无需增加 SDK 依赖。标题限 32 个 Unicode 字符，成功必须 HTTP 成功且 code 为 0，存在 data.errno 时也必须为 0。

Docker / 1Panel 配置及单实例部署边界见 [DEPLOY.md](../DEPLOY.md)。镜像支持 amd64 / arm64，工作流在发布 latest 前检查容器认证和 SQLite 重启恢复。浏览器 UUID 统一通过 `crypto.getRandomValues` 生成，支持通过 HTTP 的服务器 IP 直接访问。

`npm run check` 检查类型。`npm test` 使用独立临时数据和本机 HTTP 服务验证协议、SSE 首事件成功、环境变量代理、双端超过 16 个请求的并发、大数值配置保存、保活恢复、稳定会话、暂停删除、服务端重启恢复、Key 池可控时钟边界和轮次上限、三种通知平台、登录过期与退出、Key 迁移和共享持久化、概要与详情及浏览器写入合并，不访问真实上游。
