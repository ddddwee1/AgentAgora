# 知识交换服务

Agora 0.29 在本机保存私稿和共享缓存，服务器用 SQLite 按条目发布。每个主题只有一份可维护的共享正文，版本、证据和适用条件随条目查阅。旧编号指向合并后的条目。历史版本、离线缓存和编辑中的工作稿各有用途。

## 默认知识库

从 0.31 开始，`agora kb status` 或本机 `/kb status` 显示知识来源、当前项目和代次、候选采集策略及缓存状态。多项目工作区可加 `--project <项目>`。未配置共享服务时，`agora kb search`、`list`、`show` 和 `edit` 使用本机个人库。首次写入才创建数据库。个人笔记在同一 `AGORA_HOME` 的各工作区可用，请把限定项目可见的内容放在原项目受限库中。

- 接入服务后，默认检索本账号的工作稿、授权的项目资料及共享缓存。查询早先的离线笔记用 `agora kb search 关键词 --scope local`，阅读用 `agora kb show "$ID" --scope local`。这批笔记不会自动上传。旧版 `agora library` 命令和已登记的多库来源仍可使用。
- 采集候选只在符合授权的交付中生效。已有项目设置优先，随后读取本机 `libraries.yaml` 的可选顶层字段 `defaults: {capture: true}`，均未配置时关闭。单个项目可用 `capture: false` 覆盖全局开启。采集不会发布内容。
- 重置和恢复前会把项目候选、原有工作稿、回执与证据关联核对并保存到独立的项目库。仍属原授权范围的候选会显示原备份编号。归档证据用于查阅，验收当前交付时仍需核实。只有项目身份和授权目录延续时才能读取原项目知识。恢复较早的工作区不会撤销后来保存的知识。

**知识证据。** 一条证据关联记录某个知识版本引用了哪份任务交付报告。例如，两个条目都引用同一份测试报告，就会有两条关联。关联数量与知识条目数量、报告数量各自独立。工作区重置会保留知识正文、草稿和关联。旧报告随历史归档，恢复对应备份后可查原文。变化后的代码和环境仍需重新验证。

**共享服务配置位于本机的 `$AGORA_HOME/operator/exchange.json`。** 缺省主目录为 `~/.agora`。未切换的安装见 [0.27 多库指南](KNOWLEDGE-0.27.md)。新版先把稿件保存在本机，主动推送经自动检查后即对全部成员可见。旧提案不会自动发布。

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

打开个人凭证中 `origin` 对应的知识服务根页面，核对地址，选择本人的 `exchange.json`。macOS 在选择文件时按 ⇧ ⌘ G，可粘贴 `~/.agora/operator/exchange.json`。浏览器在本地解析文件，只向匹配的服务发送认证请求。退出或刷新会清除页面会话和未发布的编辑。网页不读取本机私库、工作稿、未决请求和受限手册。Agora Remote 里的「搜索知识库」仍只提供共享查询。

- **查阅。** 选择「全部知识」「我维护的」或标签，输入关键词搜索标题、正文、标签与附注。正文页可按目录跳转、复制链接或查看版本历史。比较两个版本时，差异包括标题、标签、适用条件和正文。
- **编辑。** 维护人可编辑自己的条目，其他成员可提交补充、更正、投票及举报。网页支持 Markdown 预览和发布前比较。点击发布并确认后才会写入。若版本已经变化，在编辑窗口核对最新差异，手工合并后再发布。遇到网络中断，在当前页面核对并重试原请求，避免重复新建。
- **治理。** 管理员在「收到举报」「已隐藏」「已撤回」中查看相应条目。从「更多操作」隐藏、恢复、转交、合并或清除内容，在「版本历史」中回滚。回滚生成新版本。清除需输入编号，会移除相关正文和历史。账号签发和停用仍由服务主机管理。
- **权限。** 网页是直接访问共享服务的人工操作入口。选择的配置为 `off` 或服务处于维护状态时，页面只读。网页操作不代替本机对 Chief 的 `ask` 确认。个人令牌代表账号权限，勿交给其他人或粘贴到聊天中。

## 记录与推送

### 保存、查看和更新

```sh
agora kb edit --file note.md --title "复核实验结果" --tags general,review --scope "同一数据集和软件版本"
agora kb pending
agora kb show "$ID"
agora kb edit "$ID" --file revised.md --expected "$REV"
```

文件只读取一次，接受不超过 128 KiB 的 UTF-8 正文。修改后用新返回的 `rev`。本机两个工作区从同一修订编辑时，过期的写入会被拒绝。先读最新工作稿，再核对并合并改动。

首次修改已有共享正文时，先看 `show "$ID" --scope shared` 的版本，再执行 `agora kb edit "$ID" --file revised.md --expected 0 --base "$BASE"`。这里的 `--scope` 在 `edit` 中表示适用条件，`show` 和 `search` 则用它限制查询范围。服务器版本冲突时保留工作稿，先 `pull`，再分别查看本机稿和 `--scope shared` 的正文。确认合并结果后，重新执行 `edit`，同时带上当前本机修订和新的 `--base`，再推送新修订。

### 选择能分享的内容

本机配置中的 `policy` 作用于共享写入，包括反馈和举报。

| 策略 | 行为 |
| --- | --- |
| `allow`（默认） | 本人或获授权的 Chief 可主动推送选定的分享稿，检查通过即共享 |
| `ask` | 本机先展示要发送的内容，由本人核对并确认。身份、动作、目标、基准版本或内容变化需重新确认 |
| `off` | 停止共享写入，保留本机记录和查阅能力 |

个人备忘在 `edit` 时加 `--local-only`。确需分享自己的一般私稿时，本人先去除不宜共享的片段，再用 `edit` 带原编号、`--expected` 和 `--shareable` 明确保存。项目导入的受限手册和已隔离稿件不走这条路径。原始日志、账号、令牌、机器地址、本机路径和内部任务标识都要留在原授权范围内。自动扫描不能代替对适用条件和共享范围的判断。

### 推送与断线

```sh
agora kb push "$ID" --expected "$REV"
agora kb pending
```

`ask` 下检查预览，用返回的 `op` 和 `confirm` 追加到原命令。只对核对过的内容使用这组值。

```sh
agora kb push "$ID" --expected "$REV" --op "$OP" --confirm "$CONFIRM"
```

成功回执只确认结果。**只有同步流程写入共享缓存。** 同一同步代次追上回执序号后，系统才结清匹配的工作稿。随后发生的修改继续保留。新账号前 7 天每天最多 20 次提交，之后每天 200 次。同一请求原样重试不重复计数。

| 遇到的情况 | 处理 |
| --- | --- |
| 推送超时、结果未知 | 用 `agora kb receipt "$OP"` 查原请求。查不到不能推断失败，只能按原请求原样重试，不能另发新号 |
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

采纳附注或合并知识前，维护者先编辑保留的正文，将核实的差异写入工作稿。两项操作分开推送。

| 目的 | 本机命令 |
| --- | --- |
| 采纳一条附注 | `agora kb push "$ID" --expected "$REV" --accept "$NOTE_ID"` |
| 合并两条正文 | `agora kb push "$ID" --expected "$REV" --merge "$OTHER" --merge-base "$OTHER_BASE"` |
| 查看版本历史 | `agora kb history "$ID"` |
| 撤回本人独立维护的条目 | `agora kb withdraw "$ID" --base "$BASE"` |

合并时以工作稿内容作为新版本，要求两边版本都匹配。另一编号变成只读别名，原投票归属保留。跨作者合并请管理员操作。单方不能撤回有他人贡献的条目，可请管理员隐藏或转交。

## 智能体与交付候选

`agora_library` 按当前任务授权显示以下动作。使用独立临时目录的任务不能写入。可写动作供有相应权限的 Chief 使用，合并、采纳和管理只向本人开放。需要确认的操作仍须本人核对。

| 动作 | 参数与用途 |
| --- | --- |
| `search` | `query`、可选 `tag` 与 `limit`。查私稿和共享缓存，`scope="shared"` 只查共享版 |
| `read` | `id` 可用编号或稳定地址。长文用 `ref` 和 `offset` 继续查阅 |
| `write` | 新建传 `title`、`content`、`expected=0`。更新带 `id` 和 `expected`，首次修改共享条目另带 `base`。附注用 `kind` 和 `target` |
| `push` | `id` 和 `expected` 指定要推送的修订。需要确认时交本人处理 |
| `feedback` | `id`、`vote` 和可选 `hardware` 表示实际使用结果 |
| `withdraw` | 先用 `read` 和 `scope="shared"` 查阅已发布版本，再传实际的 `id` 和 `base=version` 撤回 |

**Chief 撤回的边界。** 这里的作者是当前成员账号，包括本人撰写与 Agent 代写的内容。只允许获授权的 Chief 在可写任务中撤回当前账号独立维护的条目。其他成员参与过正文、存在他人有效或隐藏的附注、已采纳的附注、过期版本或旧别名均不能直接撤回。撤回使共享检索不再展示该项，历史保留。智能体不能彻底清除记录。

`allow` 下通过校验即撤回。`off` 禁止撤回。`ask` 下用 `agora kb pending` 查看待确认的编号、版本、请求号与确认摘要，确认无误后执行以下命令。同步发现目标过期时，需要重新核对。

```sh
agora kb withdraw "$ID" --base "$BASE" --op "$OP" --confirm "$CONFIRM"
```

项目可继续在 `$AGORA_HOME/libraries.yaml` 的 `policies` 下配置 `capture: true`。用 `agora workspace list` 核对工作区标识。若保留旧版配置，合并相应策略，勿覆盖其他项目。

```yaml
version: 1
sources: []
policies:
  - workspace: my-workspace
    project: main
    capture: true
```

开启采集后，每份符合条件的交付最多可附 7 条本机候选。每条记录可复用的结论、适用范围、依据和反例，并可关联已有知识。候选行在采集时与报告正文分开，网页和终端只显示正文。旧会话在读取时也会隐藏这些行。

本机操作人可用 `agora library list --scope project --project main` 查看候选，或 `agora library dismiss "$CANDIDATE" --project main` 处理不适用的候选。交付证据和草稿均不会自动成为共享正文。

## 举报与管理

`agora kb report "$ID" sensitive` 举报敏感信息。其他原因是 `incorrect`、`spam`、`unsafe`。3 个不同账号举报，或有效投票至少 5 票且错误票过半，触发自动隐藏。管理员先用 `agora kb admin list` 核对条目和版本。下表操作只允许本人用管理员身份发起。

| 目的 | 命令 |
| --- | --- |
| 隐藏或恢复 | `agora kb admin hide "$ID" --base "$BASE"` 或将 `hide` 改为 `restore` |
| 转交维护权 | `agora kb admin transfer "$ID" --base "$BASE" --to "$ACCOUNT"` |
| 回滚单条正文 | `agora kb admin rollback "$ID" --base "$BASE" --version "$OLD_VERSION"` |
| 撤销无后续操作的合并 | `agora kb admin undo "$ID" --base "$BASE"` |
| 清除敏感正文与历史 | `agora kb admin purge "$ID" --base "$BASE"` |

撤销合并时传保留的编号。若已有编辑、关联、反馈或管理操作，应核对后续贡献再拆分。清除不可用普通回滚恢复，仍离线的设备要等下次同步才会移除内容。遇到异常账号先停用，再逐条核对涉及他人的修改。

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

启动后，管理命令用 `docker compose -p agora-knowledge exec -T knowledge node /srv/knowledge.cjs` 代替 `agora-knowledge`，状态目录为 `/state`。容器内路径要在容器可读写范围内。给管理员签发凭证时不要把文件留在镜像、分发包或备份中。容器仅在主机回环地址映射端口。HTTPS 代理须保留 `Authorization`、`X-Agora-Account` 和 `X-Agora-Exchange`，禁用响应缓存与凭证日志。`GET /health` 返回 204。正文和操作需个人凭证。

### 备份与恢复

- 运行 `agora-knowledge exchange backup "$STATE" "$NEW_DIR"` 向新目录备份并检查完整性。安排定期备份，同时独立保管最新的 `exchange.sqlite.purges` 清除清单。其中也保存已撤销凭证的摘要，恢复旧数据时不得重新启用这些凭证。另行备份本机私稿、未决请求和项目证据。共享备份无法恢复某台机器的未推送内容。
- 先停止写入并保全备份后产生的记录。停服后从完整备份准备干净的恢复目录，只恢复所需的 `exchange.sqlite`，不要混用其他版本遗留的 WAL 文件。保留**最新**的清除清单，不能用旧备份覆盖。缺失最新清单时先核对已清除记录。
- 在恢复目录运行 `agora-knowledge exchange restore "$STATE"` 重放清除记录并更新同步代次。命令不会自行从备份目录搬运数据库。核对账号、停用状态、版本、清除内容和新增写入后再开放服务。在客户端执行 `agora kb pull` 并检查未决请求。

## 从 0.27 切换

服务启动时根据状态目录中的 `exchange.sqlite` 选择新版。旧 `knowledge.sqlite` 和原始凭证保留在原授权范围内。先在隔离目录操作，切换前不能直接在仍提供旧版写入的目录初始化新版。

### 试迁移

1. 备份原库、个人配置、工作区草稿、证据和本机快照。固定来源库身份、文档身份、已发布版本与内容摘要。把未决请求和未审提案单独列出，分别核对或交还提交人。
2. 根据显式绑定配对原文和项目补充。按段落去重，保留适用条件、反例和证据。不同前提分开写，矛盾需要核实。重新检查单条 128 KiB 上限，不能截断。新库的可读历史从清理后的正文开始。受限片段、原始历史和私有映射归原维护人保管。
3. 在隔离目录初始化新版、创建维护账号。用 `agora-knowledge exchange seed "$STATE" "$OWNER" "$SHARED_JSON"` 导入可共享的条目数组。每项包含稳定的 `id`、`title`、`content`、`tags`、`scope`、`kind: "article"` 和 `aliases`，可带旧共享内容的 `fingerprints` 以及 `contributors`。重跑相同输入时核对编号、正文版本、别名与反馈计数均未改变。
4. 在已配置新版的本机执行 `agora-knowledge exchange private "$WORKSPACE" "$PROJECT" "$PRIVATE_JSON"`，将受限手册导入已存在的工作区与活动项目。文件只供对应本机使用。核对原授权范围、旧链接及其锚点，确认其他成员在正文、历史和索引中都看不到受限信息。

PyPTO Flex 的一次性转换脚本要求原项目的离线备份和旧引用所在的 Git 提交。它只适用于这一组来源和原项目布局。在 AgentAgora 源码根目录运行。

```sh
node --import tsx scripts/knowledge/exchange-migrate.mjs "$SNAPSHOT_DIR" "$PROJECT_REPO" "$OLD_COMMIT"
```

仅经核对的 `migration/shared.json` 可用于服务器导入。`private.json`、证据对应表和迁移报告留在受限目录。迁移工具不会替代授权判断或硬件实测。

### 切换与回退

1. 暂停旧服务写入，补齐试迁移后的差异，再验证所有来源段落和旧引用去向。保留旧客户端、旧配置和原稿。把 `exchange-readonly` 标记文件放进新状态目录，先只读验证。旧服务需保留一个月时，在同目录准备旧库和所需授权文件，并在 `legacy-until` 文件写入包含时区的到期时间（ISO 8601）。启动时读取这个时间，过期后旧接口停止服务。
2. 在隔离服务上使用两个独立客户端核对并发去重、断网改稿、回执晚于删除、受限资料隔离与撤权清理。试验误合并撤销和备份恢复。首版只用命令行也要能处理误发。通过后移除 `exchange-readonly`，只开放新服务写入。
3. 开放前失败可恢复旧客户端及原服务。开放后出现问题先冻结新写入，保存这段时间的修改和未决操作，用旧库只读兜底。核对增量后在新库恢复，避免新旧两边同时写入。只读期结束、恢复演练通过并确认受限资料能按原权限取回后，再退役旧服务。
