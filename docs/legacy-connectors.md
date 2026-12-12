# 旧连接器与外部 OAuth 兼容说明

本文保存旧版本机开发、固定设备/目录、CLI/provider 和自备 OAuth 的使用边界，不是新版插件的安装清单。
当前主路径是 **独立 Magpie 插件 0.6.1 + 客户端原生工具通道**；版本以[插件包声明](../magpie-dot-bridge/package.json)为准。
客户端声明的读写、命令和插件工具由请求方 Agent 执行并回传结果，权限和审批仍由该 Agent 决定。
不需要先运行下述 init/device/provider，不需要预置固定设备或目录，也不需要自建外部 OAuth 才能使用新版插件。
插件安装和连接请看[插件说明](../magpie-dot-bridge/README.md)；本文不扩大旧 Key 或旧目录授权。

## 1. 回环开发模式

源码运行要求 **Node.js 24+、ES modules**，见[根包配置](../package.json)。在仓库根目录按需执行：

```sh
npm ci --ignore-scripts
node src/init.js
```

[初始化代码](../src/init.js)只用于全新的本地开发环境：任一默认网关/设备配置已存在就拒绝覆盖。
它生成随机网关与设备凭据、空的只读演示目录，默认端口为 8787；不要在已有部署上重新初始化。
随后在两个终端分别运行 `npm run gateway` 和 `npm run device`。
默认本机配置使用 `ws://127.0.0.1:8787`；本地鉴权模式仅供回环开发，禁止反代到公网。
`GET /health` 只表示进程在线；`POST /mcp` 使用 Bearer 网关令牌，并接受 JSON / event-stream 响应。
设备令牌与网关访问令牌不同，不能互换；不要整体上传本机配置或任务目录。

## 2. 固定设备与显式目录

[设备连接器](../src/device.js)读取配置参数（默认本机设备配置），仅注册 `projects` 中明确列出的目录。
示意配置如下；域名、目录和密钥均为固定占位值，**不可用于真实部署**：

```json
{
  "gateway": "wss://mcp.example.com",
  "device": "pc01",
  "token": "FAKE_DEVICE_SECRET_DO_NOT_USE_00000000000000000000",
  "projects": [{ "project": "demo", "root": "C:/example/workspace", "writable": false }]
}
```

- 根目录必须已存在、是绝对路径，不能是整个磁盘；不会自动扫描其他目录。
- 设备 ID 仅允许英文、数字、下划线、短横线；项目 ID 允许 Unicode 字母/数字及下划线、短横线。
- URL 只接受无用户名、密码、查询和片段的根地址：`wss://域名` 或 `ws://127.0.0.1:端口`。
- 连接器主动反向连接 `/device/<设备ID>`，使用独立 Bearer 设备密钥，不是 mTLS；设备不需要开放入站端口。
- 项目别名、版本和可写标记在连接时登记；绝对根路径不作为项目目录清单上传，但读取的文件内容会经过网关。
- 进程重启生成新项目版本，旧绑定需重建；仅网络重连保留版本，但会清空待审批补丁。

旧式手动文件访问先 `list_workspaces`，再 `bind_workspace(device, project)`；用 `current_workspace` 查询、`unbind_workspace` 解除。
[网关](../src/gateway.js)要求工具调用元数据中的 `openai/session`，缺少时不猜测项目（列设备例外）。
会话标识不是凭据；绑定按 issuer、resource、用户 sub、会话分隔，不以最近使用项目兜底。
local/外部 oauth 模式的手动绑定有效期为 24 小时；owner 模式由策略决定，不能一概写成固定 24 小时。
新版动态插件设备不允许手动绑定；已领取任务使用任务路由，不应套用此旧流程。

## 3. 旧直接文件通道的权限边界

下列限制来自[文件实现](../src/files.js)、[参数约束](../src/shared.js)与[设备审批](../src/device.js)，**不适用于客户端原生工具通道**：

- `list_files` 只列单层目录，最多 200 项；`read_file` 只接受不超过 **96 KiB** 的普通 UTF-8 文本，返回 SHA256。
- `read_file` 支持字符偏移分页，但整份源文件仍须满足 96 KiB；分页不是绕过大小限制。
- 扩展名白名单：`txt md mdx css html js jsx ts tsx vue svelte json yaml yml toml xml sql go py rs java cs cpp c h scss`。
- 路径使用 `/`；拒绝绝对/上级路径、点文件、符号链接或联接、硬链接文件及敏感名称；构建/依赖目录也会过滤。
- 这些文件工具不提供任意 Shell、网络、创建、删除或跨目录移动文件；连接器另有任务交换能力，不等于任意执行通道。
- `propose_patch` 要求原 SHA256 和精确唯一的 `before`；`before`/`after` 各最多 8000 个 UTF-16 码元，修改后仍不超过 96 KiB。
- 项目需显式 `writable:true` 且连接器有交互终端，否则强制只读。待审批最多 20 个，五分钟失效。
- 终端核对实际路径、行号与完整替换片段，再输入 `approve <patchId>` / `deny <patchId>`；批准不等于写入。
- 远端还须调用 `apply_patch`；补丁绑定项目、版本和绑定 ID，一次性消费并重新校验文件。超时先读回核实，不自动重放。

同目录临时文件替换可能改变 ACL、所有者或扩展属性；文件检查/替换不是抵御恶意本地进程的系统级事务。
过滤不等于脱敏，普通源码/JSON 也可能含密钥；只登记隔离目录，不登记个人目录、配置、状态或不可信工作树。
网关接触传输明文，不是端到端加密；终端审批也不能代替网关鉴权。
客户端原生工具则以当前请求实际声明的目录为准，由 Agent 执行读写/命令/插件与审批；旧白名单既不授予也不限制它的权限。

## 4. 旧 CLI 与独立 provider

[CLI](../src/submit.js)从标准输入读取提示，参数依次是配置路径、项目 ID、可选模型偏好：

```sh
node src/submit.js path/to/device-config.json demo auto
node src/provider.js path/to/device-config.json
```

此配置路径也是示意，不应指向或分发真实私有数据。两者依赖已登记项目、在线设备及网关任务中继，不是新版插件前置服务。
[provider](../src/provider.js)仅监听 `127.0.0.1:18788`，提供 `/v1/models` 和 `/v1/chat/completions`。
它从代码固定的本机 provider key 文件加载 Bearer 密钥，拒绝 Origin 请求，只允许 localhost/127.0.0.1 主机名。
模型名为 `dot-<项目>-auto` / `dot-<项目>-astra-6.3`，只是派单偏好，不保证远端实际模型。
仅最后一条 user 消息且文本以 `/dot ` 开头才派单；最多四个在途请求，结果轮询约五分钟，支持流式进度与非流式结果。
会话优先用 `x-session-id`，缺少时退回本次请求 ID，不能承诺自动跨请求续接。
[任务实现](../src/local-tasks.js)把提示、进度和结果写入本机任务目录；不要上传、提交或在文档中展示其内容。
owner 模式派单还需要与设备和项目匹配的插件 Key；通过当前进程的 `DOT_BRIDGE_KEY` 安全传入，不要把真实密钥写进命令历史或示例配置。

## 5. 外部 OAuth 兼容部署

[网关配置与验证](../src/gateway.js)仍保留 `auth.mode:"oauth"`；这是可选资源服务器模式，不等于当前 owner 内置登录模式。
外部模式自身不提供登录页、用户注册或令牌签发；由自备授权服务器处理授权码、PKCE、客户端注册/预注册和客户端回调。
此兼容路径不代表已经完成所有 ChatGPT/第三方授权服务器的端到端联调。

- `issuer` 示例为 `https://auth.example.com/`，`jwks` 为 `https://auth.example.com/.well-known/jwks.json`。
- `resource` 示例为 `https://mcp.example.com/mcp`；必须是 HTTPS，路径为 `/mcp`，无查询和片段。
- 使用 RS256/ES256 JWT **访问令牌**，不能拿 ID token 替代；校验精确 issuer、包含 resource 的 audience、必需的 `sub`/`exp`。
- `scope` 按空格分隔：至少 `workspace:read`，补丁还需 `workspace:write`；设备配置 `owner` 必须匹配令牌 `sub`。
- 固定设备 ID 和密钥分别唯一，每台独立密钥，不复用网关令牌；更换配置后重启相应进程。

默认监听回环；非 local 且显式 `CONTAINER=1` 时可监听所有接口，应配合容器网络/防火墙限制。
公网只暴露受控 HTTPS/WSS 反向代理；保留 Authorization、WWW-Authenticate、WebSocket Upgrade 和 OAuth 资源发现路径。
不要记录凭据、请求正文或文件内容；增加边缘连接/速率限制，使用低权限账户。
网关数据库相对当前工作目录保存，需固定工作目录、持久化并维持单实例；不支持任意多副本轮询分流。
外部 OAuth、固定设备密钥、旧文件补丁审批和客户端原生工具审批是不同层次，任何一层都不能替代其他层的授权。
