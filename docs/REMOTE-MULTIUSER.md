# Agora Remote 多用户站点

Agora 0.30 提供邀请注册、设备配对和按账号隔离的网页控制。每个人在自己的电脑运行 Agora 并登录自己的模型引擎。只有本机主动分享的终端才可被远程访问。账号、浏览器和设备可以分别撤销。

## 邀请一个人

在已部署多用户版的服务器运行以下命令。每位用户单独生成一个邀请码，私下交给本人。邀请码单次有效，24 小时后过期，不要发到群聊、工单或代码仓库。

```sh
docker exec agent-agora-remote-1 node admin.mjs invite
```

1. 用户打开站点，选择「使用邀请码注册或重置密码」。新用户名支持 2–64 位字母、数字及 `._@-`，密码至少 12 位。
2. 在用户电脑上运行 `agora remote pair`，也可在 TUI 打开 Remote，按 `P`。可用 `agora remote pair --name 办公电脑` 指定设备名，默认取本机主机名的第一部分。短码 5 分钟有效。
3. 在网页「我的设备」输入短码，核对设备名称和短码后批准。再在本机确认站点和账号。配对流程参考 [RFC 8628 的设备授权交互](https://www.rfc-editor.org/rfc/rfc8628.html#section-3.3)，额外要求在本机确认账号。
4. 在目标 TUI 的 Remote 面板按 `R` 开启分享。手机与电脑均可登录同一站点。停止该 TUI 的分享不影响同账号的其他 TUI。
5. 用户可运行 `agora remote` 核对设备，或用 `agora remote unpair` 撤销这台电脑的全部分享。丢失设备时使用网页「设置 → 我的设备」撤销。停用账号或重置密码后需重新配对。

用户电脑上的凭证保存在 `$AGORA_HOME/operator/remote/`，目录权限 `0700`，文件权限 `0600`。凭证按站点区分，不要复制给其他人。自建站点在运行 CLI 或 TUI 前设置 `AGORA_REMOTE_URL=wss://你的域名/agent`，网页、配对和分享使用同一个站点。

**知识库单独授权。** 只需要使用 Remote 的人无需知识库账号。需要共享知识时，管理员先核对现有库全部共享正文的可见范围，再按[知识库指南](KNOWLEDGE.md#创建服务与账号)给本人签发独立 `member` 凭证。用户按[首次接入](KNOWLEDGE.md#首次接入)配置后执行 `agora kb pull`。含内部资料的库应与对外库分开。成员离开时分别撤销两项授权。已离线的知识缓存无法立即擦除。

## 新建一个站点

把源码 `remote/` 的部署文件放到服务主机的 `/opt/agent-agora`。在该目录建立 `.env`，将示例地址替换为实际 HTTPS 站点，地址不带尾部斜线。以下是新站点配置，升级时保留原有的镜像标签和构建编号。

```dotenv
AGORA_ORIGIN=https://remote.example.org
AGORA_ACCOUNTS=/var/lib/agora-accounts/accounts.sqlite
```

```sh
unset AGORA_AUTH_FILE
docker compose -p agent-agora build remote
docker compose -p agent-agora run --rm --no-deps -T remote node admin.mjs init
docker compose -p agent-agora up -d --no-build --wait remote
docker compose -p agent-agora exec -T remote node admin.mjs invite
```

首个账号也通过邀请创建。管理命令只在服务器运行，没有可浏览其他人工作区的管理账号。代理指向 `127.0.0.1:12212`，支持 WebSocket 升级，保留 `Origin` 和 Cookie。禁用响应缓存和请求正文日志。使用非 Cloudflare 代理时清除外来 `CF-Connecting-IP` 头并在受信任入口填写真实来源地址。核对 `GET /health` 返回 204，`GET /api/features` 的 `multi` 为 `true`。

## 外部 Agent

同时更新多用户中继和发起分享的终端。反向代理需转发 `/mcp` 与 `/api/*`，保留 `Authorization`、`Origin` 和 `MCP-Protocol-Version` 请求头。关闭这些接口的缓存，避免记录授权头和请求正文。令牌随连接和签发它的登录失效，中继重启会清除全部令牌，无需迁移账号库。参见 [MCP 与 REST API 接入](REMOTE-AGENTS.md)。

## 从单用户站点切换

1. 提醒用户先处理未确认的操作和未发送草稿。备份旧部署目录、部署配置、独立凭据文件和登录卷，保留旧镜像。先在与生产隔离的环境演练。
2. 在候选目录准备上述多用户配置并构建镜像。用以下命令替代 `init`，只导入原用户名和密码校验信息。旧会话及旧通用配对密钥失效。启动正式服务前取消旧凭据文件挂载。

```sh
AGORA_AUTH_FILE=/etc/agent-agora/remote.json docker compose -p agent-agora run --rm --no-deps -T remote node admin.mjs migrate
unset AGORA_AUTH_FILE
docker compose -p agent-agora up -d --no-build --wait remote
```

3. 用原账号重新登录，在每台电脑配对。迁移时如需预配一台由原操作人管理的电脑，`migrate --bind` 支持从标准输入接收设备名 `name` 和本机新生成设备凭证的 SHA-256 十六进制摘要 `digest`。仅适用于首次初始化。设备凭证明文留在本机，不能复用旧密钥。
4. 确认健康检查、站点模式、原账号设备以及新账号的会话隔离后再发邀请。多用户模式下数据库缺失、来源不匹配或不可写时停止启动。日常自动部署沿用运行容器的账号库路径，镜像自检使用临时库。

## 管理、备份与回退

以下命令在服务器上运行。先用 `list` 核对账号和设备编号。

```sh
docker exec agent-agora-remote-1 node admin.mjs list
docker exec agent-agora-remote-1 node admin.mjs revoke "$DEVICE_ID"
docker exec agent-agora-remote-1 node admin.mjs disable "$USER_NAME"
docker exec agent-agora-remote-1 node admin.mjs reset "$USER_NAME"
```

`disable` 撤销该账号的设备、浏览器登录和进行中的授权。`reset` 同样立即停用账号并输出专用的一次性恢复码。核实本人身份后私下交付，用户通过注册入口填写原用户名、恢复码和新密码。管理操作不会取消已提交到本机的任务。

备份命令创建新文件并验证 SQLite 完整性。用独立的受限目录存放备份，文件名不能重复。备份包含密码校验信息，不应放在镜像、源码或网页目录中。

```sh
umask 077
snapshot="remote-$(date +%Y%m%d-%H%M%S).sqlite"
docker exec agent-agora-remote-1 node admin.mjs backup "/var/lib/agora-accounts/$snapshot"
docker cp "agent-agora-remote-1:/var/lib/agora-accounts/$snapshot" "$BACKUP_DIR/$snapshot"
```

容器切换失败时优先回退到兼容当前账号库的镜像。首次迁移且尚未发出邀请时，可恢复原私有站点。已有其他用户后不能直接切回共享单账号。数据库灾难恢复使用全新的目标文件，在隔离环境执行 `node admin.mjs restore <备份路径>`，并设置匹配的 `AGORA_ORIGIN`、`AGORA_ACCOUNTS`。恢复只保留账号和登录记录，所有账号默认停用，旧设备和会话不恢复。核对停用名单后逐人执行 `reset`。

## 隔离与验证

- 中继按账号、设备和分享编号定位当前连接。用户名和工作区名不参与授权。每次转发核对双方身份与当前订阅。授权和撤销的设计参考 [OWASP WebSocket 指南](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html#message-level-authorization)。
- 登录会话有效期 8 小时。草稿、通知记录和待发操作只在同一次登录中恢复。断网后原分享恢复可补发，换账号或退出时清除旧状态。两个不同的人不应共用操作系统账号或同一个本机工作区。
- 每账号最多 16 台有效设备、24 个在线连接。单实例共 96 个已认证连接，另有 32 个待配对位置。会话列表和登录通知只发到本人设备。中继能看到转发内容，不持久化任务和对话。使用者应信任站点运营者。
- 文件预览和下载需要将 `GET /api/download/` 下的请求与 WebSocket 发往同一中继实例。保留 Cookie，对这条路径关闭代理缓存、响应缓冲和含完整 URL 的访问日志。下载凭证只限当前登录使用一次，45 秒内未开始或传输停顿 45 秒会失效。浏览器切换会话、退出登录或终端关闭分享时中止传输。外部 Agent 令牌不能用于下载。
- 执行 `pnpm test remote/test` 验证双账号同名工作区、消息和答复转发、设备撤销、重连、配对、旧版迁移与恢复。发布前执行 `pnpm verify`。在测试站点用两套独立浏览器登录，实测相互不可见、换号不恢复旧草稿、网页发一条消息只执行一次、撤销一台设备不影响其他设备。
