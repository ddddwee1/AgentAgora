# 共享知识服务（0.27 旧版）

> 本页仅供未切换的安装或归档恢复使用。已启用 `operator/exchange.json` 的安装请查[新版使用与迁移指南](KNOWLEDGE.md)。服务端切换后旧库只读，不能沿用本页的审批和发布命令写入。

投稿人提交修订后，由另一位审核员核对并批准。库管理员还可自审或直接准入。Agora 在各台机器上显式同步，每次查询只读本机。用一个服务可以管理多套独立的知识库。建议把复审、实验、排障等跨项目方法放进 `general`，把硬件和编程经验放进 `ascend`。这些名字都可以自行选择。

## SQL 项目知识

项目资料、共享资料和本地编辑分开保存。每个项目私库有独立的发布历史、读授权与审核员。已有的共享库和未绑定项目仍可使用。升级到 0.27 时先升级服务端，在每个读授权域内重新同步，旧的单文件缓存不会被自动信任。

### 登记和首次同步

空私库在服务主机运行 `agora-knowledge init "$STATE" kernels private`。迁移旧项目时改用下方导入流程。给新库生成独立的同步令牌并通过 `grant` 签发个人凭证。主机操作人在现有 `libraries.yaml` 中登记授权，仓库内容不能自行增加来源。

```yaml
version: 1
sources:
  - id: ascend
    origin: https://knowledge.example.org
  - id: kernels
    private: true
    name: 内核项目
    origin: https://knowledge.example.org
    offlineHours: 168
    access:
      - workspace: kernels-dev
        projects: [main]
policies:
  - workspace: kernels-dev
    project: main
    projectLibrary: kernels
    imports: [ascend]
    capture: true
```

`workspace` 要用 `agora workspace list` 返回的准确标识。可在来源里用 `libraryUid` 固定服务提供的库实例 UUID。`reader` 可选择本机 `tokens/` 下不同的读身份文件，默认与来源同名。先在该工作区运行 `/library sync --source ascend` 和 `/library sync --source kernels`。数据只会下载到对应的本机读授权域。`/library sources` 查看各库版本。

### 阅读、编辑与审阅

```text
/library search 矩阵乘法 --scope project
/library list --scope project
/library read --id tile-layout --view effective
/library read --id tile-layout --source kernels --view raw
/library read --id tile-layout --source ascend --view raw
/library list --source kernels --view draft
/library read --id tile-layout --source kernels --view diff
```

有效视图优先显示来源、适用状态和分层引用。指定 `--source` 可直接读取原文。支持 `/library read agora://kernels/tile-layout`。读取长文时把 `ref` 和 `nextOffset` 分别传入 `--ref`、`--offset`。需要历史原文时使用 `read --source ascend --view history --id <ID> --library-uid <库身份> --uid <文档身份> --at <版本摘要>`，参数来自父项记录。历史按需联网读取，每次检查阅读权限。

```text
/library save knowledge/new.md --file ./note.md --expected 0 --source kernels
/library read knowledge/new.md --view draft --source kernels
/library save knowledge/new.md --file ./updated.md --expected 1 --ref <写入引用> --source kernels
/library assess knowledge/new.md --source kernels
/library review knowledge/new.md --source kernels
/library submit knowledge/new.md --source kernels --ref <材料摘要> --message "补充实测边界"
```

`--file` 只在本机导入 UTF-8 正文，不会跟踪该文件。`knowledge/new.md` 是库内逻辑路径，卡片可在文首写稳定的 YAML `id`。已有发布版但还没有本地修订时，先读 `--view draft`，用返回的 `rev` 和 `ref` 保存。Chief 通过 `agora_library(action="save", sourceId="kernels", path="knowledge/new.md", expected=0, content="正文")` 直接保存，无需实体文件。可附 `candidateId` 关联有效交付。临时工作副本通过候选交接，不写主项目草稿。

**第一遍提案命令只显示预览。** 在绑定 SQL 私库的项目中，投稿、删除、直接准入和人工决定都要核对发送内容，再于原命令后追加 `--operation <操作ID> --confirm <确认摘要>`。发送身份、动作、正文、基线或说明改变后需重新预览。若断线，先用 `/library review --source kernels --operation <操作ID>` 查原回执。旧请求仅能重试相同内容，已驳回后重新提审需要新的操作 ID。技术评审无权替用户批准。

共享贡献请从目标共享库的正文另建该库的草稿。用 `--source ascend` 贯穿读取、保存、评审和投稿，核对实际增删改和脱敏情况。禁止把私有项目元数据、继承关系和本机证据直接作为共享正文。也要核对评审模型是否获准接收材料。

### 并发、继承与恢复

- 草稿仅存在工作区 `state.sqlite`。旧修订可以用 `read --view draft --revision N` 查阅。写时带当前 `--expected` 和 `--ref`。`save --resolve discard` 放弃草稿，`--resolve restore --revision N` 从历史另建修订，`--resolve delete` 记录删除意图。提议删除需再显式执行 `library delete` 和确认。
- 同一目标存在不同编辑时，`read --view diff` 展示原基线、本机稿和当前同步版本。核实后用 `save --resolve rebase --file <新稿>` 明确换基或另存。收到旧提案的回执不会清掉新稿。内容相同也要独立核对提案状态。
- 独立卡无需父项。项目扩展可将共享原文返回的 `anchor` 对象写入项目卡 YAML 的 `inherit`。其字段为 `mode`、`source`、`libraryUid`、`docUid`、`revision`、`version` 和 `sha256`。`mode: extension` 绑定已核对的父项，`mode: reference` 跟随同一身份的最新快照。只允许指向一个直接共享父项。同名无显式关系时按来源区分。
- 父快照落后先同步。父正文变更后旧扩展隔离，核对证据后显式更新绑定。父项被删或身份改变时停止组合。同库 `links` 仍用于导航。重新绑定不能替代实测。
- 私库默认允许离线读取 168 小时。可在本机对应来源中设置 `offlineHours: permanent`，已授权的快照就不会因时间流逝而过期。若设为正数，上限为 720 小时，到期后需联机同步。离线时无法即时感知撤权。同步确认读授权失效后，客户端会清空对应读缓存。只读缓存和工作区数据库应独立备份，删除工作区前导出未提交的稿件。
- 在支持的 macOS 主机上，配置知识来源后，Agora 会对标准模型子进程限制个人凭证、同步令牌、缓存和操作人验证目录的直接访问。其他平台需用单独的系统用户或沙箱隔离模型。角色检查不能保护同一账号下任意启动的程序。

### 从项目仓归档历史

在完整、干净的仓库上执行 `node scripts/import-project.mjs <仓库> <新目录> <库名> [整理稿.json]`。先 `pnpm build`。导入器归档知识目录和文档目录下的历史原件、路径、文件模式和提交映射，校验导出字节。历史断链不会成为有效正文。可选整理稿含 `head`、`sourceId` 和 `articles` 数组，每项为 `path`、`content` 和 `sha256`，既有卡须保留 ID 和路径。整理稿只能经审阅后提供。

用 `agora-knowledge export-project <目录> <库名> <原件修订号> <新空目录>` 恢复指定版本的项目文件。用 `verify` 校验服务端发布历史。在独立暂存区配置该库的令牌和管理员。确认数据库已关闭、备份目标服务并验证回滚后，服务主机可执行 `python3 scripts/knowledge/merge-private.py <暂存目录> <服务状态目录> <库名>`。它只接收单个新私库，遇到重名或校验失败即停止。核对实际权限、快照和恢复结果后再退役仓库目录。

## 选择发布单位

| 边界 | 什么时候用 | 示例 |
|---|---|---|
| 库 | 需要独立的发布权限、版本、同步节奏或使用范围 | `general` 和 `ascend` |
| 目录 | 同一套发布内容需要按主题浏览 | `knowledge/research/`、`knowledge/engineering/` |
| 文档 | 一条可以单独引用的结论、方法或经验 | `id: controlled-comparison` |
| 项目草稿 | 尚未提审的本地编辑 | 工作区 SQLite，未绑定项目可使用文件 |

每库独立提交。查多个库时，结果逐条注明来源和版本。若几个主题必须同时切换版本，就将它们放在一个库的不同目录。目录只用于组织内容，能同步该库的机器会得到该版本全部正文。

## 先在一台机器上跑通

发布包提供 `bin/agora` 和 `bin/agora-knowledge`。从源码运行时先执行 `pnpm build`，再将下文的 `agora-knowledge` 和 `agora` 分别换成 `node packages/cli/dist/knowledge.js` 和 `node packages/cli/dist/bin.js`。示例在源码或解包目录下运行，需要 Node.js 22.22 或更高版本。

在第一个终端选择新的服务数据目录，创建空库、同步令牌和两个独立的演练身份。正式使用时，每个人只领取自己的凭证。

```sh
STATE="$HOME/agora-knowledge-demo"
agora-knowledge init "$STATE" general
agora-knowledge grant "$STATE" general writer contributor http://127.0.0.1:8789 "$STATE/writer.json"
agora-knowledge grant "$STATE" general editor reviewer http://127.0.0.1:8789 "$STATE/editor.json"
agora-knowledge token "$STATE" general
agora-knowledge serve "$STATE" 8789
```

打开 `http://127.0.0.1:8789/`，选择 `writer.json`，点「新建提案」。把 `docs/examples/general/knowledge/collaboration/review.md` 的相对路径 `knowledge/collaboration/review.md` 和正文填入对应字段并提交。退出后选择 `editor.json`，核对改动，写审核意见，选择「批准并发布」。在第二个终端设置独立的演练工作区。

```sh
STATE="$HOME/agora-knowledge-demo"
export AGORA_HOME="$(mktemp -d /tmp/agora-kb.XXXXXXXX)"
mkdir -m 700 "$AGORA_HOME/tokens"
install -m 600 "$STATE/tokens/general" "$AGORA_HOME/tokens/general"
cat > "$AGORA_HOME/libraries.yaml" <<'YAML'
version: 1
sources:
  - id: general
    name: 通用方法
    origin: http://127.0.0.1:8789
YAML
agora library sources
agora library sync --source general
agora library search 复审
agora library list --source general --prefix knowledge/collaboration
```

停止第一个终端的服务，再在第二个终端运行 `agora library search 复审`，应能读到相同内容。使用搜索命中的 `ref` 和 `path` 核对原文。结束演练时在第二个终端执行 `agora daemon stop`。该终端的 `AGORA_HOME` 仍指向演练目录。

## 常驻部署与多库选择

服务默认监听 `127.0.0.1:8789`。为知识服务分配独立的 HTTPS 主机名，将整个站点转发至此回环地址。反向代理应保留 `Authorization`、`X-Agora-Base` 和 304 响应，关闭缓存及请求头日志。数据库放在工作区以外，数据目录权限设为 `0700`。`GET /health` 返回 204。站点首页仅提供凭证入口。

使用 Docker 时，在源码目录执行 `pnpm build:knowledge`，将 `dist/knowledge/` 内的全部文件（含 `.env`）上传到服务主机的独立目录。Compose 使用独立项目 `agora-knowledge`，仅对主机回环地址映射端口。以下示例适用于全新的空库。迁移已有库时先完成下文导入，把通过验收的数据库放到空数据目录，跳过同名库的 `init` 步骤。

```sh
install -d -m 700 -o 33879 -g 33879 /var/lib/agora-knowledge
docker compose -p agora-knowledge build
docker compose -p agora-knowledge run --rm --no-deps knowledge init /state general
docker compose -p agora-knowledge run --rm --no-deps knowledge token /state general
docker compose -p agora-knowledge up -d --no-build --wait
```

容器内的管理命令用 `docker compose -p agora-knowledge exec -T knowledge node /srv/knowledge.cjs` 代替 `agora-knowledge`，数据目录参数用 `/state`。仅同步已发布正文的机器使用下面的只读令牌。

用 `agora-knowledge token <state> <id>` 为每个库生成令牌。命令拒绝覆盖已有文件。通过受控渠道将它交给获准下载该库的机器，存为 `$AGORA_HOME/tokens/<id>`，文件权限 `0600`。同步时核对权限，查询时不读令牌。库级令牌由同一库的机器共用，需要收回时替换服务端文件并重新分发。已同步到磁盘的副本在断网时仍能读。要求即时撤销离线副本的资料应留在其他系统。

主机操作人维护 `$AGORA_HOME/libraries.yaml`，服务端和各机器都使用稳定的库 ID。示例配置如下。

```yaml
version: 1
sources:
  - id: general
    name: 通用方法
    origin: https://knowledge.example.org
  - id: ascend
    name: Ascend 工程
    origin: https://knowledge.example.org
    access:
      - workspace: kernels
        projects: [main, benchmarks]
      - workspace: compiler
        projects: [runtime]
```

- 库 ID 使用 1–64 个小写英文字母、数字、下划线或连字符，以字母或数字开头。最多登记 16 个库。`origin` 仅填源站，省略结尾斜杠。明文 HTTP 只允许使用回环 IP。客户端拒绝重定向。相同 ID 变更源站时需先核对新来源，在新数据目录验证后再切换。
- 省略 `access` 允许所有本机工作区，空数组表示全部关闭。单条授权绑定一个工作区，省略 `projects` 允许该工作区所有项目。无项目上下文时只能查无需指定项目的库。使用 `agora library sources --workspace kernels --project main` 核对。项目在同名重建后仍匹配原配置，调整团队时也要复核授权。
- 配置只约束 Agora 接口。使用相同系统账号的其他进程可能读取本机数据。不同保密范围应使用独立账号和数据目录。模型、项目文件及网页都不能向同步接口指定远端、令牌、路径或任意历史版本。
- 本机用户可执行 `agora library sync --source ascend --workspace kernels --project main`。可写任务中的 Chief 可在获得授权后通过 `agora_library` 同步当前项目可见的一个库。服务不可达时仍可使用最后一次成功同步的快照。网页 Remote 仅转发已授权的查询与原文结果。

## 投稿、审阅与发布

| 凭证 | 能做什么 |
|---|---|
| 同步令牌 | 下载本库当前公开给成员的定稿，不能列出或提交提案 |
| 个人 `contributor` | 阅读定稿，新增、修改或删除文档的提案，查看自己的处理记录，撤回自己的待审提案 |
| 个人 `reviewer` | 另可查看本库全部提案、批准或驳回他人的提案。不能审核自己的提案 |
| 库管理员 `admin` | 可审核他人的提案，自审通过自己的提案，或明确执行直接准入。须说明理由，保留完整记录 |

### 管理成员

在服务主机按库授权。`ORIGIN` 必须与使用者打开的 HTTPS 站点完全相同。每人每库使用唯一标识，管理员不能将同一人的多个标识当作独立审核人。凭证文件采用独占创建，含完整身份令牌，权限为 `0600`。通过受控渠道单独交付，完成后移除服务主机上的交付副本。服务在数据库中只保存凭证摘要。撤销身份后，旧凭证不能再次访问接口，原作者及审核记录保留。

```sh
agora-knowledge grant "$STATE" general alice contributor "$ORIGIN" ./alice-general.json
agora-knowledge grant "$STATE" general bob reviewer "$ORIGIN" ./bob-general.json
agora-knowledge role "$STATE" general bob admin
agora-knowledge members "$STATE" general
agora-knowledge revoke "$STATE" general alice
```

分发个人凭证时不要放进仓库、对话、Agent 工作目录或共享同步目录。审核员不应把凭证交给代写提案的工具。操作系统相同账号下的进程有可能读取凭证文件。

修改角色使用 `role`，已签发凭证仍可使用，权限以服务端的当前成员记录为准。只有实际需要独立发布权限的人才应设为 `admin`。角色仅在指定库生效。服务主机上的授权管理仍独立于线上审批。

### 在 Agora 内操作

个人凭证放入 `~/.config/agora-knowledge/<id>.json`，权限设为 `0600`。库 ID、服务地址必须与本机 `libraries.yaml` 一致。首次提审前先执行 `/library sync --source general`。下面的示例使用本机交互终端，在普通 Shell 中把 `/library` 换成 `agora library`。

| 目的 | 示例 |
|---|---|
| 提审目标库的草稿 | `/library submit knowledge/guide.md --source general --message "补充验收流程" [--description "详细说明"]` |
| 提议删除已发布文档 | `/library delete knowledge/old.md --source general --message "已由新版替代"` |
| 查看提案列表 | `/library review --source general` |
| 发起技术评审 | `/library assess <提案ID> --source general --double` |
| 对照原文与新正文 | `/library review <提案ID> --source general` |
| 批准他人提案或管理员自审（无文件冲突可加 `--rebase`） | `/library approve <提案ID> --source general --message "已验证流程" [--rebase]` |
| 驳回 | `/library reject <提案ID> --source general --message "缺少复现步骤"` |
| 撤回本人的待审提案 | `/library withdraw <提案ID> --source general --message "修订后再提交"` |
| 管理员直接准入 | `/library admit knowledge/guide.md --source general --message "已核对记录，直接发布"` |
| 忽略本机已处理的知识候选 | `/library dismiss <候选ID> --project main --message "已归档"` |

`--project` 可以选定项目。提交和直接准入读取选定目标库的 SQL 草稿，未绑定项目读取 `.agora/knowledge/` 文件，按相同路径新增或更新整篇正文。提案固定到当前本机快照，版本过期时先同步并核对新正文。`approve`、`reject` 和 `withdraw` 会读取服务端对应提案摘要，还可附加 `--ref <fingerprint>` 核对之前查看的内容。审批完成后本机自动尝试同步，若同步失败，只需重试 `/library sync`，无需重复发布。

可写任务中的 Chief 可用 `save` 在已绑定的 SQL 项目里整理本地稿件。向共享库发送前，操作人核对实际载荷并确认。配置和示例见[SQL 项目知识](#sql-项目知识)。

### 技术评审与开发沉淀

**审核已有提案**。本机执行 `/library review --source general`，选定 ID 查看变更。点击「发起技术评审」或执行下列命令。多个活跃项目时显式选择 `--project`，跨仓验证请在已获准使用该库和设备的工作区发起。

```text
/library assess <提案ID> --source general --project main --double
/status --wave <waveId>
/library review <提案ID> --source general --project main
```

`review` 只查看材料和本机记录。`assess` 向已配置的模型发送所选文档的路径和前后正文（大篇编辑使用完整紧凑差异或受限分页），先检查疑似凭据、本机路径或原始日志并指出具体行号。发送前请确认材料可提供给这些模型。普通小批次默认一人，有环境声明、删除或 `--double` 时要求两位。默认依次取开发者、Chief 和项目负责人预设中的不同引擎，可用本机 `reviewers` 限定（支持引擎名或 `{adapter, model, effort}` 结构化配置，便于单引擎双模型双评）。缺一位会显示覆盖不足。模型分别审阅，程序逐篇汇总（自动还原被截断的长答复并标记格式异常）。发现分歧时保留所有意见，可用 `--double --fresh` 再做一轮。单批直接注入最多 8 篇、64 KiB。大篇由只读审阅者用 `agora_context` 连续读完指定材料。漏页不计覆盖。一次最多 8 批，多余篇目请另行评审。

重复发起会复用同一评审，结束后加 `--fresh` 可重新跑。评审结束或取消后清理临时材料副本。审阅报告和模型会话按正常任务规则留存。查看时重新对照内容、基版本、项目代次和提案状态。只有评审意见完整、无阻断、必需实测都通过时才可交人工决定。缺少设备或版本不符时保留文档意见。在其他机器或工作区看不到本机评审，外部实测报告可在文首 YAML 中写 `externalEvidence: {source: report-1, input: shapes-v1}`。报告会单列出处和输入，供人工核对。**提案仍整份批准或驳回。评审不会自动发布。**

**开发中沉淀**。在本机 `$AGORA_HOME/libraries.yaml` 的顶层、与 `sources` 同级加入 `policies`。只需自动收集时，保留示例中的 `workspace`、`project`、`capture` 即可。省略 `capture` 默认关闭。工作区标识使用 `agora workspace list` 或启动时指定的 `--workspace` 核对。

```yaml
policies:
  - workspace: kernels
    project: main
    capture: true
    reviewers: [codex-app-server, agy-acp]
    cases:
      - id: tiling-precision
        check: check-tiling.py
        resource: lab-npu
        expects: {device: Ascend950, cann: "expected-version"}
        input: shapes-v1
        limit: {metric: max_abs_error, op: "<=", value: 0.001}
```

正常开发交付可附 0 至 3 条短候选，带结论、适用条件、依据、反例和旧知识 ID。用 `/library list --scope project --project main` 查看当前项目待处理的有效候选（加 `--all` 可查看已忽略或已整理的候选，`/library dismiss <ID>` 忽略，提审时带 `--candidate <ID>` 自动标为已整理）。它们只在本机，不会写入草稿或共享库；阅读带有本机反例候选的旧知识时会自动附带本机提醒。用 `/task report <任务ID>` 回查依据。可请有写权限的 Chief 将所选候选整理成本地 SQL 草稿，遇到与旧结论冲突的证据请保留双方依据。提审前按需评审一篇或多篇。

```text
/library assess knowledge/a.md knowledge/b.md --source general
/library review knowledge/a.md knowledge/b.md --source general
/library submit knowledge/a.md knowledge/b.md --source general --ref <材料摘要> --message "补充适用边界"
```

也可由有文档权限、正在执行可写任务的 Chief 通过 `agora_library(action="assess", sourceId="general", paths=["knowledge/a.md","knowledge/b.md"])` 评审项目草稿。服务端提案由本机操作人选择。草稿的 `ref` 绑定库、服务、基版本及每篇路径、操作和字节。带上它能防止提交已改动的稿件。提交后第一次查看提案时，系统核对服务端返回的作者、标题、提案指纹和实际变更，原样提交的稿件可沿用本机文档意见。审批使用 `proposal.fingerprint`，不要用材料摘要。管理员可将上例的 `submit` 改为 `admit` 直接准入，证据缺口会随操作回执显示。

**专用环境**。将脚本放到工作区根目录的 `.agora/checks/`，人工核对后执行 `agora checks refresh` 固定脚本摘要。配置必须指向这个已登记的 `.py` 或 `.sh` 文件。示例设备和版本需换成实际值。稿件只在开头的 YAML 元数据里声明需求。

```yaml
---
id: tiling
requires: {case: tiling-precision, device: Ascend950, cann: "expected-version", input: shapes-v1}
---
```

当设备条件匹配多项时，加 `--case tiling-precision` 选择一项。未登记的命令、文中脚本和临时下载的依赖不会自动运行。工作区根目录必须有干净的 Git 提交，验证任务取得目录写锁和设备独占权后才执行。同一 Daemon 内资源别名相同的任务排队，其他进程和其他机器须另行协调。一次评审最多运行 8 个独立用例，相同用例只运行一次。脚本需自行探测环境、运行对应的测试并将结果写入 `AGORA_RECEIPT_FILE`，另可读取 `AGORA_CHECK_CASE` 和 `AGORA_MATERIAL_SHA256`。下面仅示意文件格式，禁止把固定结果作为实测回执。

```json
{"caseId":"tiling-precision","status":"passed","env":{"device":"Ascend950","cann":"expected-version"},"input":"shapes-v1","criterion":"max_abs_error <= 0.001","metric":"max_abs_error","value":0.0003}
```

回执须为 8 KiB 以内的普通 JSON 文件，状态为 `passed`、`failed` 或 `untested`。主机核对执行结果、环境、输入、判据、版本和脚本。验证任务直接执行已登记脚本，不拉起模型会话，且忽略 `.agora/knowledge/` 下尚未提交的草稿；支持为非根项目目录登记各自脚本。无 `limit` / `limits` 约束的功能用例可省略 `metric` 和 `value`；配置 `limit` 或 `limits` 数组时支持多指标 `<=` / `>=` 校验。只有退出码成功、状态和约束匹配、提交及脚本未变才计为通过。脚本正常退出却只打印 SKIP、缺回执、设备不符或结果未知都不算通过，并在本机报告中给出脱敏后的失败诊断。用例本身是否足以证明主张需要审阅者判断。改动脚本后需重新登记并重测。

### 网页操作

1. 打开服务首页，选择对应库的个人凭证。页面校验站点地址，凭证只保存在当前页面内存。退出后需要重新选择。
2. 通过「新建提案」写新文档，或在「已发布文档」打开原文后点「提议修改」。删除也会生成提案。提交后可以从「待审核」查看或撤回。
3. 管理员可在自己的待审提案中选择「自审并发布」，也可以在新建或修订正文时选择「直接准入并发布」并填写理由。普通审核员由另一位审核员复核。审核时对照原文与提案，核对依据，填写意见，再批准或驳回。审批绑定整个提案的内容摘要，不能在审批时改正文。如果基版本已有更新，作者需基于最新版重新提交。旧提案可以撤回或驳回。
4. 审核与发布同事务完成。批准后，到「已处理」核对审核员、审核时间、意见和发布版本。其他机器仍需 `agora library sync --source general` 才能看见新版本。

### 命令行和批量修改

`queue` 返回本库当前完整 `version`。提案文件包含 `base`（该版本）、简短 `title` 和 `changes` 数组。每项为 `path` 与 `content`，正文填写完整的新版 Markdown，`null` 表示删除。单个提案限 64 个路径，变更数据最多 1 MiB，单人每库最多 50 项待审。相同内容重复提交会返回同一份待审提案。所有改动一起通过或一起驳回。

```sh
agora-knowledge queue ./alice-general.json
agora-knowledge submit ./alice-general.json ./proposal.json
agora-knowledge queue ./bob-general.json
agora-knowledge show ./bob-general.json "$ID"
agora-knowledge approve ./bob-general.json "$ID" "$FINGERPRINT" "已复核证据和关联文档"
```

`ID` 与 `FINGERPRINT` 来自审核员实际查阅的提案。驳回用 `reject`，作者撤回用 `withdraw`，两者均要填写说明。直接准入使用 `POST /v1/libraries/<id>/admissions`，在提案中额外提供 `reason`。其他个人 API 通过 `GET /v1/libraries/<id>/proposals?page=0`、`GET /v1/libraries/<id>/proposals/<ID>` 查看列表与详情。在相同路径上使用 POST 可提交提案或做出决定，后者需要 `action`、`fingerprint` 和 `reason`。服务端从凭证确定身份，普通投稿人和审核员不能直接发布。管理员直接准入也会在同一事务内生成提案并登记决定。`decisionMode` 中的 `review`、`self`、`direct` 分别表示独立审核、管理员自审和管理员直接准入。

### 历史与恢复

```sh
agora-knowledge libraries "$STATE"
agora-knowledge verify "$STATE"
agora-knowledge history "$STATE" general
agora-knowledge export "$STATE" general 1 ./edition
```

维护者导出目标历史版本，按当前版与目标版本的差异准备恢复提案，走同一套独立审核流程。旧版不会被覆盖。需要同时恢复多个相互引用的文档时将它们放在一份提案内。

正文是 `knowledge/` 下 UTF-8 编码的 `.md` 文件。目录可以嵌套。建议给每篇正文一个稳定的 YAML `id`，文档改名或搬家时保留 ID。未指定则以相对路径作为 ID。`links` 只列出本库文档 ID，发布时检查同版 ID 唯一和引用完整。正文的原始换行、标题、证据和链接都按字节保存。根目录的 `README.md`、旧 `library.id` 和 `knowledge/` 下的辅助文件随历史导出，离线客户端只接收正文。

```markdown
---
id: review-handoff
title: 复审交接
links: [lossless-migration]
---
# 复审交接

记录待核版本、实际验证的范围和遗留问题。
```

`history` 和 `export` 只在维护者主机运行。每次发布以事务追加版本，服务端按内容摘要去重。需要备份时用 SQLite 一致性备份，或停止服务和维护命令后完整备份数据目录，包含仍存在的 WAL 文件。恢复后先核对 `history` 和导出结果。若客户端已有版本缺失于恢复后的历史，同步会拒绝覆盖，需先恢复完整历史。

## 从原 Git 库迁移

**升级前安排切换窗口。** 新版共享库运行时仅使用同步好的 SQLite 快照。它不会读取旧 `published/.git`，旧 Git 引用也不会被自动改写为新版引用。原仓和原客户端可用于切换前核对。

1. 核对旧库的 `refs/remotes/origin/published` 与最后一次获批发布相同，暂停旧库写入并独立备份。导入器只读本机固定提交，不联网。
2. 在源码目录构建，用一个尚不存在的私有目录演练。`ascend` 是新库 ID，可自行指定。

```sh
pnpm build
OLD="$HOME/.agora/published"
STATE="$HOME/knowledge-import"
node scripts/import-knowledge.mjs "$OLD" "$STATE" ascend
node packages/cli/dist/knowledge.js history "$STATE" ascend
```

3. 查看 `migration.json`。逐版记录原提交、新修订、新版本、文件路径、大小和 SHA-256。导入器重新导出每个版本并逐字节对比。它接受完整线性发布历史，遇到浅克隆、合并历史、不支持的文件或校验失败会终止。中途失败的目录不得上线，排除原因后换一个空目录重试。
4. 可在同一服务另行初始化 `general`。先给两套隔离客户端分别同步，再停掉服务，核对来源、摘要和引用。保留旧仓用于审计，应在新服务验收后结束旧仓写入。正式切换前若旧库有更新，须重新固定并验收最新版本。
5. 需要撤销整个切换时，停用新发布入口并恢复旧客户端与原仓。若新服务已接收后续发布，先导出这些新增内容并核对差异，避免旧库缺失更新。

## 一致性和容量

每库当前版最多 4096 篇，正文共 8 MiB，单篇 128 KiB，传输包最多 16 MiB。版本不变时返回 304，变化时支持 `X-Agora-Delta: 1` 增量拉取变更块与 gzip 压缩，服务端按版本缓存完整快照编码。客户端核对库名、修订、版本摘要、路径、字节数和每篇 SHA-256 后在事务中切换，并同步维护本机 SQLite FTS5 全文索引（含中文双字索引）、元数据表与反向引用表。版本引用只允许核对本机当前版本，历史复核由维护者导出对应修订。普通检索词和未提交的项目草稿留在本机。主动提交提案时，服务会收到拟议正文和审核意见。

跨库查找按库轮流读取，共用 4096 项、8 MiB 和 8 秒预算，最多返回 20 个命中。支持 `--tag`、`--kind` 按元数据筛选，支持 `read --id <docId>` 按稳定文档 ID 读取并自动附带反向引用与本机反例候选提醒；标题和精准命中优先，其次看关键词密度与 BM25 得分。查看结果中的 `sources`、`partial` 和 `truncated`，必要时用 `--source` 或 `--prefix` 缩小范围。`--prefix knowledge/collaboration` 只匹配该目录下的文档。目录清单每次最多展示 200 项。
