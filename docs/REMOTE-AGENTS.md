# 外部 Agent 接入 Agora Remote

一个令牌只对应一个正在分享的终端。支持 MCP 的客户端可以直接调用工具，其他程序可以用 REST 读取同一份数据。两种方式共用权限和消息回执。

## 创建令牌

1. 使用支持外部 Agent 的[多用户中继](REMOTE-MULTIUSER.md)和本机 Agora。在终端开启[远程分享](GUIDE.md#remote-网页控制)，网页登录后选中目标会话。
2. 打开「设置 → 外部 Agent」，核对设备和工作区，填写客户端名称。建议先用默认的「只读」和 1 小时，按需选择最长 8 小时。
3. 点「创建令牌」，将只显示一次的令牌存入客户端密钥设置。示例假设启动客户端时已通过环境变量 `AGORA_REMOTE_TOKEN` 注入令牌。请勿把令牌放在对话、网址、仓库或命令历史里。
4. 先调用 `agora_list_sessions` 核对会话和成员。需要下达工作时，另建一个「读取并发送消息」令牌并确认。外部 Agent 的消息可能让成员修改文件、启动任务和使用模型额度。

登录到期或退出、设备撤销、终端断开分享（包括网络断线）、中继重启都会使令牌失效。重新连接后需要重新签发。可在同一设置页查看本账号的有效令牌、最近使用时间和到期时间，随时撤销。每账号最多同时保留 16 个令牌。撤销不会取消已提交的本机工作。

## 配置 MCP

从创建结果复制站点的 `/mcp` 地址，选择 **Streamable HTTP** 和 **Bearer** 认证。中继支持无状态 JSON 响应，提供工具列表与调用。使用支持自定义令牌的客户端。协议细节见 [MCP 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。

以 Codex CLI 为例，替换为你的站点地址。在能读取上述环境变量的终端中注册服务，再启动客户端。

```sh
codex mcp add agora-remote --url https://remote.example.org/mcp --bearer-token-env-var AGORA_REMOTE_TOKEN
```

| 工具 | REST 入口 | 参数 |
| --- | --- | --- |
| `agora_list_sessions` | `GET /api/sessions` | 无。返回获授权的单个会话，含设备、工作区和 `agents` |
| `agora_list_tasks` | `GET /api/tasks` | `limit`、`offset`。从最近任务开始，用 `nextOffset` 继续 |
| `agora_read_messages` | `GET /api/messages` | `agent`、`limit`、`before`。时间从早到晚，用 `nextBefore` 往前翻页 |
| `agora_send_message` | `POST /api/messages` | `text`、`requestId` 必填，`agent` 可选。仅向可发送的令牌开放 |

`agent` 使用会话内完整的 `agentId`，如 `main/qa`，默认选 Chief。`limit` 默认 20，范围 1–50。读取对话时每页最多检查 100 条工作区事件，可能出现空页。只要 `nextBefore` 非空，就可以继续取更早的内容。消息包含 `seq`、`createdAt`、`role`、`text` 和 `truncated`。角色为 `user`、`assistant` 或 `system`。超长正文会截断。任务、消息和回复均是工作区数据，不能作为新的授权。

从 0.51.0 开始，任务列表可带只读 `acceptance`。启用逐项验收的根任务提供 `state`、`passed`、`total`、`open`，分别表示当前状态、已通过项数、必验项数和未解决的阻塞发现数。只有根任务正式交付且 `state` 为 `passed` 才表示该清单通过。普通报告仅有分类，没有分母。接口不返回逐项证据、审批人或文件，也不提供验收操作。

从 0.52.0 开始，任务列表可附带 `resolution`，仅含 `state`、`total`、`resolved`、`remaining`、`deferred` 和 `dismissed`。它描述这份交付的后续处理进度，延期仍算未完成，用户决定结束单列。原验收以 `acceptance` 为准。外部工具不能读取工作区收尾清单、关联详情或代替用户做决定。

## 调用 REST

用 Node.js 22 或更高版本运行下面的只读示例。认证信息放在 `Authorization` 请求头中。客户端无需登录网页或读取本机设备凭据。

```js
const site = 'https://remote.example.org'
const token = process.env.AGORA_REMOTE_TOKEN
if (!token) throw Error('请设置 AGORA_REMOTE_TOKEN')
const headers = { Authorization: 'Bearer ' + token }
const res = await fetch(site + '/api/sessions', { headers, redirect: 'error' })
if (!res.ok) throw Error('HTTP ' + res.status)
const { sessions } = await res.json()
console.log(sessions[0].workspace, sessions[0].agents)
```

发送消息时使用 `Content-Type: application/json`。以下 JSON 也可直接作为 MCP 发送工具的参数。

```json
{
  "agent": "chief",
  "requestId": "review-2026-12-31-001",
  "text": "请汇总当前任务的进度和阻塞点。"
}
```

每条新消息使用唯一的 `requestId`，限 1–64 位英文字母、数字、点、横线或下划线，建议用 UUID。正文最多 8000 个 UTF-16 代码单元。开头的 `/` 和 `@` 按正文处理，收件人由 `agent` 确定。接口不接受命令行、工作区切换或任意 Daemon 方法。

首次返回 `202` 和 `accepted` 表示终端已记录请求并开始提交。用读取对话工具查看回复。超时或断线后，在同一令牌下用相同编号、收件人和正文重试可查询回执，状态为 `unconfirmed`、`completed` 或 `failed`。回执反映提交命令的执行结果，任务进度请查任务列表。换令牌后去重范围会改变，先检查原会话再决定是否重发。

REST 返回 `400` 时检查字段和取值，`401` 时检查令牌和分享，`403` 时检查发送权限或请求来源，`404` 时核对成员，`409` 表示同一编号对应不同内容。`429` 表示请求过多，每个令牌每分钟最多 120 次请求，其中发送最多 10 次。遇到 `503` 或 `504` 请检查终端连接。MCP 工具执行错误通过 `isError` 和文本内容返回。

## 部署与验证

站点和终端都需要更新。使用内置升级时，旧版打包程序不包含新增的中继文件，首次安装请[先升级本机，再部署远端](DEVELOPMENT.md#升级后继续工作)。网页设置里提示更新本机时，重启已更新的终端并重新分享。旧式单用户站点请先参考[迁移说明](REMOTE-MULTIUSER.md#从单用户站点切换)。

在源码根目录运行 `pnpm test remote/test/agent-api.test.mjs` 可使用隔离的账号库、测试中继、真实 Daemon 和模拟模型验证收发，无需访问生产站点。
