# 知识交换服务

Agora 0.29 在本机保存私稿和共享缓存，服务器用 SQLite 按条目发布。每个主题只有一份可维护的共享正文，版本、证据和适用条件随条目查阅。旧编号指向合并后的条目。历史版本、离线缓存和编辑中的工作稿各有用途。

## 默认知识库

`agora kb` 显示知识来源、缓存状态、本机稿件和未决请求。未配置共享服务时，`agora kb search`、`show` 和 `edit` 使用本机个人库。`search` 不带关键词就列出全部。首次写入才创建数据库。个人笔记在同一 `AGORA_HOME` 的各工作区可用，请把限定项目可见的内容放在原项目受限库中。

- 接入服务后，默认检索本账号的工作稿、授权的项目资料及共享缓存。查询早先的离线笔记用 `agora kb search 关键词 --scope local`，阅读用 `agora kb show "$ID" --scope local`。这批笔记不会自动上传。
- 重置和恢复工作区不影响知识库。恢复较早的工作区不会撤销后来保存的知识。

**共享服务配置位于本机的 `$AGORA_HOME/operator/exchange.json`。** 缺省主目录为 `~/.agora`。稿件先保存在本机，推送经自动检查后即对全部成员可见。站点开启[访客浏览](#开放访客浏览)后，任何能访问站点的人都能阅读已发布的正文和附注，包括自动推送的内容。

## 目标结束后的自动整理

自 0.41.0 起，工作区的 `agora.config.yaml` 支持以下配置。下列值也是旧工作区未配置时的默认值。

```yaml
knowledge:
  autoCapture: true
  includeFailures: true
  autoPublish: false
  maxEntriesPerGoal: 5
```

目标完成、部分成功或失败后，系统筛选已交付报告和已确认结束的失败记录。暂停、取消、结果未知、仅有计划或缺少验证材料时不发起整理。设置 `includeFailures: false` 可排除失败目标和失败验证。设置 `autoCapture: false` 可停用，已有知识保留。升级不回填历史目标。

符合条件时，后台用当前 Chief 的模型和推理档位额外做一次文本评估，可能产生费用。模型接收筛选过的报告片段以及本机缓存里相关的共享正文或本项目自动稿片段。带有“仅限本机”等明确限制的报告和有非共享知识阅读记录的任务不入选。不要在报告里写凭据或原始日志。整理不读取项目文件、不运行实验、不派发任务。用户交互或升级会打断整理，受中断的评估最多再尝试一次。

每个目标最多保留 `maxEntriesPerGoal` 条（1 到 20）。Chief 对照已有条目，写出结论、适用条件、原文依据和未覆盖范围。系统核对引用原文、重复内容和修订号。模型对报告的判断仍可能有误，应用到其他版本或设备时要重新验证。只给未经人工改写的本项目自动稿追加证据。对共享知识的补充和更正另存为附注，不覆盖原文。

在执行面板查看「知识沉淀」。Chief 可用 `agora_context(view="knowledge")` 查最近 3 个目标的整理记录，选传 `limit`（1 到 20）或指定 `waveId`。结果包含状态、计数、可见条目和来源引用。网页执行面板只呈现统计和来源任务，私稿正文及分享操作留在本机。整理结果记录当时的分享情况，当前状态以 `agora kb` 为准。

### 自动整理稿的分享权限

默认只保存本机稿，手动推送遵循原有策略。未接入服务时使用个人库。接入服务后，只有项目配置 `knowledge.autoPublish: true` 才会尝试分享新整理的稿件。

| 本机操作人配置 | 自动整理后的行为 |
| --- | --- |
| `policy` 为 `off` | 仅保存本机稿 |
| `policy` 为 `ask`，或未给自动发布授权 | 生成本机预览，等待本人核对 |
| `policy` 为 `allow` 且本机 `autoPublish` 为 `true` | 新建条目、附注和更正通过既有检查后可自动推送 |

本机授权需在仓库外的 `$AGORA_HOME/operator/exchange.json` 中增加顶层字段 `"autoPublish": true`。入队时与推送时都要满足授权条件。失败反例和向已有稿件追加的内容始终留待本人处理。不会自动确认预览或重发未决请求。

## 由 Chief 盘点稿件

Chief 在用户对话和执行任务时可调用 `agora_library(action="status")`。该动作只读本机快照，既不联网也不创建知识库。需要确认服务端最新状态时，先在本机执行 `agora kb pull`。

- `cache.articles` 是与网页列表对应的主条目数。`cache.notes` 和 `cache.corrections` 分别统计附注和更正，`cache.total` 保留全部共享记录的总数。比较前请核对上次同步时间、可用状态和撤权标志。未接入时 `configured=false`，各项计数均为零。
- `personalCount`、`restrictedCount` 和 `localOnlyDraftCount` 分别统计本机个人笔记、当前项目受限条目和仅限本机的工作稿，三者之和是 `localOnlyCount`。已隔离的工作稿单列 `isolatedDraftCount`。这些类别只返回数量。
- `draftCount` 是可列出元数据的稿件总数。`drafts` 每页默认 50 条，`limit` 为 1 至 200，后续页传 `offset=nextOffset`。每条列出编号、标题、本机修订、共享基准版本及状态。`new` 为新稿，`edited` 为已有共享正文的本机修改，`conflict` 需比对共享版本。
- `requestCount` 统计未决请求，`requests` 按动作和阶段汇总。同一修订有未决推送时稿件也会显示该阶段。`preview` 等本人确认，`sending` 发送中或结果未知，`received` 已收到回执、等待同步。若未决的是旧修订，`earlierPush` 单列其修订和阶段。不要把稿件数和请求数相加。

该动作不提供正文、预览、请求号或确认摘要。查看完整待发内容和确认操作仍用本机 `agora kb`。Worker 和 Remote 的知识检索入口没有这个动作。

## 首次接入

向管理员取得本人的独立凭证文件。管理员可先按[服务部署](#服务部署)创建账号。把文件安全放到本机的 `operator/exchange.json`，目录权限设为 `0700`，文件权限设为 `0600`。文件包含 `origin`、`account`、`token` 和 `policy`。不要提交到仓库、发给智能体或贴在命令行中。每台机器单独配置，私稿不跨机同步。

在项目根目录执行首次拉取。文中的命令可在本机终端运行，交互界面把 `agora kb` 换成 `/kb`。下文用 `ID` 表示搜索或编辑返回的编号，`REV` 表示工作稿的本机修订号，`BASE` 表示已发布条目的版本号。把示例中的变量设为实际返回值。

```sh
agora kb pull
agora kb search 复审
agora kb search 复审 --scope shared
agora kb show "$ID"
agora kb show "$ID" --scope shared
```

- 本机搜索优先显示自己尚未发布的工作稿。`--scope shared` 只看已同步的共享正文。可用 `agora kb search 版本 --tag ascend` 在本机按标签筛选，标签不限制阅读权限。Remote 只能搜索和阅读共享内容。
- 可以直接传入 `agora://kb/<编号>#<锚点>`。旧链接按原库、原编号和章节定位。长文返回 `nextOffset` 时，给同一条 `show` 命令追加 `--ref "$REF" --offset "$NEXT"`。版本改变后重读。
- 离线查询使用上次成功同步的缓存，不设到期时间。搜索会在后台尝试刷新，查询不等待网络。需要确认同步结果时用 `pull` 显式更新。超时保留缓存，服务明确撤权后移除该身份的共享缓存和索引。设备离线时无法即时收到清除通知。

## 在网页查阅与维护

**条目时间。** 列表和详情页按浏览器所在时区显示时间，详情页精确到秒。「入库时间」是条目首次发布或导入共享库的时间。「编辑时间」记录最近一次编辑、采纳、合并、撤销合并或回滚，初版显示「未编辑」。单独添加附注、投票、举报、隐藏、恢复展示或转交维护权都不会改变原文的编辑时间。

**访客查阅。** 站点开放访客浏览后，在首页点「免凭证只读浏览」，或直接打开站点的 `/read`。可搜索、按标签筛选、阅读当前共享正文及附注、复制条目链接。链接可直接打开对应条目。访客看不到维护人账号、贡献者列表、历史版本、反馈和举报数据，也不能编辑、投票或执行管理操作。点右上角「登录」可用个人凭证继续查看当前条目。

**成员登录。** 打开个人凭证中 `origin` 对应的知识服务根页面，核对地址，选择本人的 `exchange.json`。选择文件时在 macOS 上按 ⇧ ⌘ G，在 Linux 上按 Ctrl+L，可粘贴 `~/.agora/operator/exchange.json`。Agora 装在 WSL 时，从 Windows 的文件选择框打开 `\\wsl.localhost`，再进入发行版的主目录。浏览器在本地解析文件，只向匹配的服务发送认证请求。退出或刷新会清除页面会话和未发布的编辑。网页不读取本机私库、工作稿、未决请求和受限手册。Agora Remote 里的「搜索知识库」仍只提供共享查询。

- **查阅。** 选择「全部知识」「我维护的」或标签，输入关键词搜索标题、正文、标签与附注。正文页可按目录跳转、复制链接或查看版本历史。比较两个版本时，差异包括标题、标签、适用条件和正文。
- **编辑。** 维护人可编辑自己的条目，其他成员可提交补充、更正、投票及举报。网页支持 Markdown 预览和发布前比较。点击发布并确认后才会写入。若版本已经变化，在编辑窗口核对最新差异，手工合并后再发布。遇到网络中断，在当前页面核对并重试原请求，避免重复新建。
- **治理。** 管理员在「收到举报」「已隐藏」「已撤回」中查看相应条目。从「更多操作」隐藏、恢复、转交、合并或清除内容，在「版本历史」中回滚。回滚生成新版本。清除需输入编号，会移除相关正文和历史。账号签发和停用仍由服务主机管理。
- **权限。** 网页是直接访问共享服务的人工操作入口。选择的配置为 `off` 或服务处于维护状态时，页面只读。网页操作不代替本机对 Chief 的 `ask` 确认。个人令牌代表账号权限，勿交给其他人或粘贴到聊天中。

## 记录与推送

### 保存、查看和更新

```sh
agora kb edit --file note.md --title "复核实验结果" --tags general,review --scope "同一数据集和软件版本"
agora kb
agora kb show "$ID"
agora kb edit "$ID" --file revised.md --expected "$REV"
```

文件只读取一次，接受不超过 128 KiB 的 UTF-8 正文。修改后用新返回的 `rev`。本机两个工作区从同一修订编辑时，过期的写入会被拒绝。先读最新工作稿，再核对并合并改动。

首次修改已有共享正文时，先看 `show "$ID" --scope shared` 的版本，再执行 `agora kb edit "$ID" --file revised.md --expected 0 --base "$BASE"`。这里的 `--scope` 在 `edit` 中表示适用条件，`show` 和 `search` 则用它限制查询范围。服务器版本冲突时保留工作稿，先 `pull`，再分别查看本机稿和 `--scope shared` 的正文。确认合并结果后，重新执行 `edit`，同时带上当前本机修订和新的 `--base`，再推送新修订。

### 选择能分享的内容

本机配置中的 `policy` 作用于共享写入，包括反馈和撤回。

| 策略 | 行为 |
| --- | --- |
| `allow`（默认） | 本人或获授权的 Chief 可主动推送选定的分享稿，检查通过即共享 |
| `ask` | 本机先展示要发送的内容，由本人核对并确认。身份、动作、目标、基准版本或内容变化需重新确认 |
| `off` | 停止共享写入，保留本机记录和查阅能力 |

个人备忘在 `edit` 时加 `--local-only`。确需分享自己的一般私稿时，本人先去除不宜共享的片段，再用 `edit` 带原编号、`--expected` 和 `--shareable` 明确保存。项目导入的受限手册和已隔离稿件不走这条路径。原始日志、账号、令牌、机器地址、本机路径和内部任务标识都要留在原授权范围内。自动扫描不能代替对适用条件和共享范围的判断。

### 推送与断线

```sh
agora kb push "$ID" --expected "$REV"
```

`ask` 下检查预览，用返回的 `op` 和 `confirm` 追加到原命令。只对核对过的内容使用这组值。`agora kb` 随时列出待确认和结果未知的请求。

```sh
agora kb push "$ID" --expected "$REV" --op "$OP" --confirm "$CONFIRM"
```

成功回执只确认结果。**只有同步流程写入共享缓存。** 同一同步代次追上回执序号后，系统才结清匹配的工作稿。随后发生的修改继续保留。所有账号的每日提交次数均无上限。同一请求原样重试会返回原回执，避免重复写入。

| 遇到的情况 | 处理 |
| --- | --- |
| 推送超时、结果未知 | 原样重新执行同一条命令。它先查原请求的回执，查不到才用原请求号重发，不会重复发布 |
| 新建时断线，之后又改稿 | 可继续编辑。先核对原操作并拉取，新稿沿用第一次获得的共享编号和基准版本 |
| 已删除的条目收到旧回执 | 旧回执不能复活正文或倒退同步位置。后续私稿隔离保留，不自动发布 |
| 换服务或从备份恢复 | 核对服务与账号。代次改变时重建缓存，重新核对未决请求，不能只凭旧序号结清 |

## 复用、反馈与更正

完全一致的投稿复用原编号，不增加版本，不获得他人正文的修改权。已并入的旧文由来源指纹指向保留的条目。新增标签需要核对时保留工作稿，联系维护者更新。相似的标题或术语仅供对照。先比较设备、软件版本和使用条件，结论相反时保留双方证据。

```sh
agora kb feedback "$ID" useful
agora kb feedback "$ID" tested --hardware cpu
agora kb edit --kind note --target "$ID" --file evidence.md --title "补充复现实验"
agora kb edit --kind correction --target "$ID" --file correction.md --title "说明不适用的版本"
```

后两条分别新建附注稿，只写差异、条件和依据。需要共享时推送各自的稿件编号及修订号。票型为 `useful`、`unhelpful`、`wrong`、`tested`。只有实测才选 `tested`，可附 `cpu`、`gpu`、`ascend910` 或 `ascend950`。同一账号按最近一票计数，不上传阅读记录。

采纳附注、合并条目和查看版本历史在[网页](#在网页查阅与维护)上操作。维护者在编辑窗口把核实的差异写入保留的正文，采纳和合并分开发布。本人独立维护的条目可用 `agora kb withdraw "$ID" --base "$BASE"` 撤回。

合并时以编辑后的正文作为新版本，要求两边版本都匹配。另一编号变成只读别名，原投票归属保留。跨作者合并请管理员操作。单方不能撤回有他人贡献的条目，可请管理员隐藏或转交。

## 智能体直接写入

执行任务的成员和对话中的 Chief 都可以用 `agora_library` 做以下动作，直接写稿和推送，使用独立临时目录的任务也一样。合并、采纳和管理只向本人开放。需要确认的操作仍须本人核对。

| 动作 | 参数与用途 |
| --- | --- |
| `search` | `query`、可选 `tag` 与 `limit`。查私稿和共享缓存，`scope="shared"` 只查共享版 |
| `read` | `id` 可用编号或稳定地址。长文用 `ref` 和 `offset` 继续查阅 |
| `write` | 把值得复用的结论、依据和适用边界存为本机稿。新建传 `title`、`content`、`expected=0`。更新带 `id` 和 `expected`，首次修改共享条目另带 `base`。附注用 `kind` 和 `target` |
| `push` | `id` 和 `expected` 指定要推送的修订。需要确认时交本人处理 |
| `feedback` | `id`、`vote` 和可选 `hardware` 表示实际使用结果 |
| `withdraw` | 先用 `read` 和 `scope="shared"` 查阅已发布版本，再传实际的 `id` 和 `base=version` 撤回 |

**智能体撤回的边界。** 这里的作者是当前账号，包括本人撰写与智能体代写的内容。智能体只能撤回当前账号独立维护的条目。其他成员参与过正文、存在他人有效或隐藏的附注、已采纳的附注、过期版本或旧别名均不能直接撤回。撤回使共享检索不再展示该项，历史保留。智能体不能彻底清除记录。

`allow` 下通过校验即撤回。`off` 禁止撤回。`ask` 下用 `agora kb` 查看待确认的编号、版本、请求号与确认摘要，确认无误后执行以下命令。同步发现目标过期时，需要重新核对。

```sh
agora kb withdraw "$ID" --base "$BASE" --op "$OP" --confirm "$CONFIRM"
```

## 举报与管理

举报和管理都在[网页](#在网页查阅与维护)上操作。在条目页点「举报」并选择原因。3 个不同账号举报，或有效投票至少 5 票且错误票过半，触发自动隐藏。管理员在「收到举报」「已隐藏」「已撤回」中核对条目，再隐藏、恢复、转交、回滚、撤销合并或清除。

撤销合并要求合并之后没有其他操作。若已有编辑、关联、反馈或管理操作，应核对后续贡献再拆分。清除不可用普通回滚恢复，仍离线的设备要等下次同步才会移除内容。遇到异常账号先停用，再逐条核对涉及他人的修改。

## 服务部署

### 创建服务与账号

使用独立的状态目录和个人凭证。下例在安装了 `agora-knowledge` 的服务主机运行。`STATE` 指向仓库外的受限目录，`ORIGIN` 为客户端实际使用的 HTTPS 来源，不带路径或尾部斜线。本机演练可用 `http://127.0.0.1:8789`。`KEY_FILE` 为新的临时凭证文件，必须在仓库之外。用实际的稳定账号替换 `maintainer`。

```sh
umask 077
agora-knowledge exchange init "$STATE"
agora-knowledge exchange user add "$STATE" maintainer admin "$ORIGIN" "$KEY_FILE"
agora-knowledge exchange status "$STATE"
agora-knowledge serve "$STATE" 8789
```

常规成员使用 `member`。每个账号单独生成凭证并安全交付，交付后移除临时文件。用 `agora-knowledge exchange user list "$STATE"` 核对账号，`agora-knowledge exchange user revoke "$STATE" "$ACCOUNT"` 停用账号。重新签发前先撤销旧授权，同名账号必须属于同一人。停用凭证不会远程擦除已离线的设备。

若账号有异常写入，先 `revoke`，再运行 `agora-knowledge exchange user quarantine "$STATE" "$ACCOUNT"`。它会隔离该账号独立维护的条目，列出涉及其他贡献者的内容供逐条核对。

### 容器部署

从源码根目录执行 `pnpm build:knowledge`，将 `dist/knowledge/` 全部内容（含 `.env`）复制到服务主机的独立目录。首次空库部署在该目录执行以下命令。迁移时使用已核对的状态目录，跳过初始化。

```sh
install -d -m 700 -o 33879 -g 33879 /var/lib/agora-knowledge
docker compose -p agora-knowledge build
docker compose -p agora-knowledge run --rm --no-deps knowledge exchange init /state
docker compose -p agora-knowledge up -d --no-build --wait
```

启动后，管理命令用 `docker compose -p agora-knowledge exec -T knowledge node /srv/knowledge.cjs` 代替 `agora-knowledge`，状态目录为 `/state`。容器内路径要在容器可读写范围内。给管理员签发凭证时不要把文件留在镜像、分发包或备份中。容器仅在主机回环地址映射端口。HTTPS 代理须保留 `Authorization`、`X-Agora-Account` 和 `X-Agora-Exchange`，禁用响应缓存与凭证日志。`GET /health` 返回 204。

### 开放访客浏览

默认关闭。开启前请核对现有共享内容和后续发布范围，尤其是自动推送。**开启后，任何能访问站点的人都能通过网页或只读接口获取全部当前共享正文和附注。** 标题、标签、适用条件和正文中的文字按原样提供。内部资料请使用独立的私有站点。

在服务主机创建空文件 `touch "$STATE/exchange-public-read"` 即可开启。按上述容器部署时，主机上的 `STATE` 为 `/var/lib/agora-knowledge`。重新打开首页可见「免凭证只读浏览」。移除该文件即可关闭，下一次访客请求会被拒绝，无需重启。已下载或复制的内容无法收回。

该开关只开放 `GET /v1/public/entries` 和 `GET /v1/public/entries/<编号或编码后的地址>`。隐藏、撤回和清除的内容以及关联附注不再返回。成员同步、历史、回执、写入和管理接口仍需个人凭证。访客模式不修改 CLI、智能体和 Agora Remote 的权限。

### 导入已有条目

`agora-knowledge exchange seed "$STATE" "$OWNER" "$SHARED_JSON"` 导入可共享的条目数组。每项包含稳定的 `id`、`title`、`content`、`tags`、`scope`、`kind: "article"` 和 `aliases`。重跑相同输入时编号、正文版本、别名与反馈计数均不变。受限手册不进共享库，在对应的本机用 `agora-knowledge exchange private "$WORKSPACE" "$PRIVATE_JSON"` 导入已有工作区。

### 备份与恢复

- 运行 `agora-knowledge exchange backup "$STATE" "$NEW_DIR"` 向新目录备份并检查完整性。安排定期备份，同时独立保管最新的 `exchange.sqlite.purges` 清除清单。其中也保存已撤销凭证的摘要，恢复旧数据时不得重新启用这些凭证。另行备份本机私稿、未决请求和项目证据。共享备份无法恢复某台机器的未推送内容。
- 先停止写入并保全备份后产生的记录。停服后从完整备份准备干净的恢复目录，只恢复所需的 `exchange.sqlite`，不要混用其他版本遗留的 WAL 文件。保留**最新**的清除清单，不能用旧备份覆盖。缺失最新清单时先核对已清除记录。
- 在恢复目录运行 `agora-knowledge exchange restore "$STATE"` 重放清除记录并更新同步代次。命令不会自行从备份目录搬运数据库。核对账号、停用状态、版本、清除内容和新增写入后再开放服务。在客户端执行 `agora kb pull` 并检查未决请求。
