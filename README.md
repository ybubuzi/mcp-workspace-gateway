# MCP 多设备项目网关

Node.js 24+，ES modules。一个 ChatGPT 自定义 MCP 入口，多个主动上线的设备。首版使用单进程网关、SQLite、外部 OAuth 授权服务器和设备独立密钥，不需要安装 Magpie。仅供受信任的个人设备使用，未做生产安全审计。

## 已部署的轻量版（单用户，优先看这里）

[云端接入与操作说明](deploy/接入.md)。线上使用内置 owner OAuth、事件订阅、12 个工具以及反向设备连接。下文保留旧版本地模式与自备 OAuth 模式的说明，不要用它们覆盖已部署的私有配置。

## 活跃会话试运行（默认关闭）

Magpie 插件通过原生 `chat.headers(input.sessionID)` 获取会话身份，无需 DSH 或其他 Agent 专属扩展。只把本机命名空间内的哈希发送给网关，服务器不保存对话正文或结果文本。客户端自身如何标识会话仍取决于 Magpie 的识别能力，应先用 `/dot status` 核对跨轮稳定性和不同会话的区分。

管理台「活跃会话试运行」可以从一次真实消息建立的会话记录中选择一个会话，开启20分钟、最多3轮的试运行。Dot 必须先刷新 MCP 元数据，加载 `complete_and_wait`。同一领取线程先 `claim_task`，仅当领取结果包含 `activeChannel.enabled` 时使用 `complete_and_wait`，不要求创建子代理。该工具先交付结果，再按管理员配置等待15/30/60秒（默认60秒）领取同一会话下一条消息。收到 `next.task` 直接处理；返回 idle、limit、cancelled 或 unavailable 则结束，不循环空等。

等待中的同会话消息直接唤醒该工具请求，不再入 Events 队列；没有等待者、窗口超时或试运行停用时走原有 Events。领取锁按 owner、设备、项目版本、会话和执行线程校验。已投出的 Webhook 不能撤回，但重复领取不会造成并发执行。停用只关闭后续等待，不取消已领取任务。初版不保证首轮响应速度、永久驻留或原生逐 Token 流。

## 客户端原生工具（0.5）

新的 Magpie 插件支持标准 OpenAI `tools` / `tool_calls` / `tool` 结果闭环。`claim_task` 返回当前客户端实际工具目录和运行上下文提示。Dot 通过 `call_local_tool` 提出操作，插件把它返回给请求方 Agent 执行，再通过 `get_local_tool_result` 回传实际结果。Dot 云端 exec 仍只操作云端，不能替代本地终端。只有 Agent 已暴露的插件工具可以调用；读写、命令、网络与审批由 Agent 原有策略控制，不在网关或 Magpie 中偷偷授予整盘/管理员权限。

工具目录支持随下一次客户端请求更新和撤回。服务端不持久化原始参数、文件内容或工具结果；这些暂存于本机任务目录。一次本地工具结果查询最多40秒，仍未完成时查询同一个 callId，不重复提交操作；这与聊天的默认60秒活跃等待是独立机制。长命令优先使用客户端原有后台作业工具。取消后仍在执行或丢失回执的操作需人工核实，不自动重做。

## 本机运行

在仓库根目录执行 `npm ci --ignore-scripts`。首次使用运行 `node src/init.js`，如果已有 `.local/gateway.json`、`.local/device.json` 则跳过。初始化仅创建随机凭据与一个空的只读目录。不要把 `.local` 整体上传到服务器。

开两个终端，分别运行：

```sh
npm run gateway
npm run device
```

默认只监听 `127.0.0.1:8787`。`GET /health` 仅表示进程在线。`POST /mcp` 使用 Streamable HTTP，要求 `Authorization: Bearer <本机 auth.token>` 和 `Accept: application/json, text/event-stream`。本机模式仅供回环使用，禁止将它反代到公网。普通 MCP 客户端如果不传 `_meta["openai/session"]`，只能列出设备，不能隐式绑定。

### 注册自己的设备与项目

把 `.local/device.json` 中的 `projects` 数组替换为你明确允许的目录。示意：

```json
[
  { "project": "商城前端", "root": "G:/work/shop-ui", "writable": false },
  { "project": "文档", "root": "G:/work/docs", "writable": true }
]
```

目录必须存在。设备编号只接受英文、数字、下划线、短横线；项目编号可以用中文。设备启动后自动注册所有配置项目，不扫描其他目录。只上传别名、版本和可写状态，文件内容会在被读取时经网关传给模型。重启连接器后需重新绑定；仅网络重连不改变项目版本，但会清空待审批补丁。

## 从 ChatGPT 使用

1. 在支持自定义 MCP 写入的 ChatGPT 网页工作区，添加自己的 `https://mcp.example.com/mcp`，连接 OAuth 账号，启用工具。账号与管理员权限是前提。
2. 在新对话说：“使用项目网关，列出我的设备，绑定 pc01 的商城前端。”
3. “列出根目录，读取 src/main.ts。” 后续操作不再传设备或项目。另一个对话需要独立绑定。
4. “把标题从商城改为品牌商城，先预览。” 对照设备终端中的文件、行号和完整替换片段；在设备终端输入 `approve <补丁编号>` 或 `deny <补丁编号>`。批准不等于写入。
5. 在原对话说：“应用刚才的补丁。” 若文件已变化或超过五分钟，需重新读取、预览与批准。网络超时时先重新读取，不要自动重放。
6. “解除当前项目绑定。” 不会影响其他对话。

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| list_workspaces | 无 | 本人设备及在线项目 |
| bind_workspace | device, project | 创建或替换本对话绑定，固定有效期 24 小时 |
| current_workspace / unbind_workspace | 无 | 查询或解除 |
| list_files | path，默认 `.` | 单层目录，最多 200 项 |
| read_file | path | UTF-8 文本和 sha256，最大 96 KiB |
| propose_patch | path, sha256, before, after | 唯一匹配的一段替换，每段最多 8000 个 UTF-16 码元 |
| apply_patch | patchId | 仅执行本对话、本项目、已在终端批准的一次性修改 |

网关只接受工具调用元数据里的 `openai/session`，没有时拒绝猜测。它不是身份凭证；权限来自验证后的 OAuth 主体及设备归属。绑定键按 issuer、resource、sub 和对话标识分隔，不以最近使用的项目兜底。同一对话的并发操作可能返回忙，请串行调用。切换或解除后旧补丁失去可用绑定。连接器无交互终端时强制只读。

## 自有服务器部署（未联调）

### 1. 身份服务

准备支持 ChatGPT OAuth 客户端的授权服务器，配置授权码 + PKCE、客户端注册或预注册、ChatGPT 所示回调地址、授权服务器发现及 JWKS。要求签发 RS256 或 ES256 JWT **访问令牌**，`iss` 精确匹配 issuer，`aud` 包含公开 MCP resource，包含 `sub`、`exp` 和以空格分隔的 `scope`。为 MCP 使用独立 audience，授予 `workspace:read`，需要修改时再允许 `workspace:write`。本项目是资源服务器，不提供登录页、用户注册或令牌签发。不要使用 ID token 代替访问令牌。

### 2. 配置网关

服务器只需复制源码、package.json 和锁文件，使用独立低权限账户，执行 `npm ci --ignore-scripts`。每台设备分别执行 `npm run --silent key` 生成一个新密钥，通过安全方式仅发给对应设备。创建私有 `.local/gateway.json`（以下占位值必须替换）：

```json
{
  "port": 8787,
  "auth": {
    "mode": "oauth",
    "issuer": "https://auth.example.com/",
    "jwks": "https://auth.example.com/.well-known/jwks.json",
    "resource": "https://mcp.example.com/mcp"
  },
  "devices": [
    { "device": "pc01", "owner": "授权服务器返回的用户sub", "token": "替换为设备独立随机密钥" }
  ]
}
```

`owner` 必须是访问令牌的 `sub`，不是昵称。增加设备就追加一行，禁止复用密钥。修改配置后重启网关。数据库在当前工作目录 `.local/bindings.sqlite`，固定工作目录，保持单实例，不要用多进程轮询分流。限制配置目录权限，持久化数据库。启动 `npm run gateway`。

### 3. HTTPS 与 WSS

域名解析到服务器。防火墙不要对公网开放 8787。由同机反向代理终结 TLS，保留 Authorization、WWW-Authenticate、WebSocket Upgrade，避免记录请求正文、凭据和文件内容。Caddy 示例：

```caddyfile
mcp.example.com {
    @gateway path /mcp /device/* /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp
    handle @gateway {
        reverse_proxy 127.0.0.1:8787
    }
    respond 404
}
```

在边缘增加连接数及速率限制。设备运行环境不需要开放入站端口。设备端 `.local/device.json` 示例：

```json
{
  "gateway": "wss://mcp.example.com",
  "device": "pc01",
  "token": "与服务器pc01对应的随机密钥",
  "projects": [{ "project": "商城前端", "root": "G:/work/shop-ui", "writable": false }]
}
```

运行 `npm run device`。连接器主动建立 WSS，网关作为 MCP 客户端沿该连接调用设备上的 MCP 服务。设备凭据为独立 Bearer 密钥，不是 mTLS；泄露后立即更换并重启两端。设备只信任自己控制的网关，网关可以读取已登记项目内允许的文本。

## 边界与已知限制

- 仅允许内置文件工具，不转发任意 MCP、Shell、网络请求，不新建、删除或跨目录移动用户文件。修改采用同目录临时文件替换，可能改变 ACL、所有者或扩展属性。重要文件先备份。
- 路径使用 `/` 分隔，拒绝上级路径、绝对路径、点文件、符号链接、联接、硬链接及部分敏感文件名。允许的扩展名见 `src/files.js`。过滤不等于内容脱敏；普通源码和 JSON 中也可能含有密钥。只注册隔离过、无敏感数据的目录，避免整个用户目录、网关自身配置和不可信工作树。
- 文件检查与替换之间不是操作系统级事务，不能抵御恶意本地进程并发换路径。避免多个连接器同时操作同一目录，用专用低权限系统账号限制真实可访问范围。
- 本地审批不能代替服务端鉴权。设备进程需运行在可信交互终端。网关接触传输明文，不是端到端加密。模型可能被文件内容诱导，务必检查设备端展示的实际变更。
- 上线前确认官方客户端实际传递会话标识，分别检查两个对话、刷新与分支、断线重连、换绑及写入审批。当前不支持多网关副本、后台无人值守写入或自动发现整盘项目。
