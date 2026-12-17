# AgentAgora

在一个终端里管理多个本地项目。Chief 可以亲自执行、直接邀请 Worker，也可以让项目 PM 组织分工。支持 Codex、AGY，也可以只安装其中一种。

要在本仓库开发 Agora 本身，请直接看 [用 Agora 开发 Agora](#用-agora-开发-agora)。要从手机或另一台电脑操作本地会话，请看 [Remote 网页控制](#remote-网页控制)。

## 启动

首次运行时，Agora 会在本机保存工作区和会话。可以用 `AGORA_HOME` 指定存储目录。同一个工作区的启动、更新和恢复命令须使用同一目录。

需要 Node.js 22.22 或更高版本、Git 和至少一种已登录的引擎。建议先用 `agora doctor` 检查当前平台与引擎版本。请先在本机登录所需的引擎。新工作区默认自动批准范围内的原生工具调用（`yolo`）。只在可信的仓库和远程会话中使用。

**使用本地发布包**。在目标系统上解压对应平台的 `agent-agora-*.tar.gz`，进入解压出的目录，执行下列命令。将第二行替换成自己的项目目录。

```sh
export PATH="$PWD/bin:$PATH"
cd ~/projects/my-app
agora doctor
agora init
agora
```

**从源码构建**。在仓库根目录执行以下命令。需要仓库指定版本的 pnpm。发布包写入 `dist/`，其中包含 CLI、Daemon、MCP 桥接程序和运行依赖。此命令不会发布到远端。

```sh
pnpm install --frozen-lockfile
pnpm release:local
```

本地开发也可用 `pnpm build` 后直接运行 `node packages/cli/dist/bin.js help`。

## 从一个目标开始

直接输入目标即可开始。想固定执行人、限制只读或要求独立验收时，可在 TUI、网页或命令行指定。

```sh
agora run "修复窄屏列表滚动并补一个测试"
agora run "只分析依赖关系" --read-only
agora run "修改后请另一人复核" --project main --review required
agora run "更新快速入门" --chief
```

- 所有活跃项目共用工作区根目录且未规定互审或强制验收时，普通 `run` 直接交给 Chief。`--project` 按项目路由，`--worker` 指定执行人，`--chief` 要求 Chief 亲自处理。多个独立仓库仍可由 Chief 统一协调。
- TUI 和网页都能输入 `@main/gpt 请检查这个实现` 或 `/run --read-only 检查依赖`。同名成员要带项目名。成员空闲时直接接任务，忙碌时收到补充指令。只读请求不会插入正在执行的写任务。网页可点 `@` 选人、点「只读」限制写入、点 `/` 找命令。手机回车换行，点发送才提交。
- 评审结束后，Chief 会先说明建议、实际影响和目前需要你决定的事。方案末尾单列的「技术细节」默认收起。网页点击展开，终端在对话页按 `o` 或点「全文」切换。遇到把问题放在后面的长方案，界面会标明「待决定项摘录」，可随时查看原文。展开内容不会代表你批准方案。
- 需要核对每位评审者的原始意见时，在任务详情中点「查看交付」，或运行 `agora task report <taskId>`。读取已有交付不会启动模型。
- 任务页显示活动时间、等待原因、已识别的改动和最近检查。用量按引擎统计已结束轮次的实际报告，输入、缓存输入和输出分列。缓存输入可能已计入总输入，未报告的用量保持未知。

| 审核策略 | 效果 |
|---|---|
| `auto`（默认） | 普通任务以最终回答或主动提交的产物交付，无需额外审核轮次。 |
| `required` | 要求另一位成员验收，退回后由原作者继续。 |

可在项目下设置 `review: required` 强制独立验收。指定验收人、正式评审、契约和手动合并仍按各自的验收要求执行。已交付与已独立审核分别显示。自动记录最终回答、可识别的 Git 变化和登记的检查结果。未执行检查时，检查状态保持未知。

AGY 新建和恢复会话时直接加载 Agora 按角色提供的工具定义，其他 MCP 服务沿用原本的加载方式。

AGY 或 Codex 自动升级后，只要协议和所需权限能力仍然兼容，就可以继续使用，无需同步更新 Agora。`agora doctor` 显示本机安装情况和平台支持，版本号仅用于诊断。新建和恢复会话时会自动检查协议与沙箱设置，不额外发送模型消息。

如果任务提示“本轮未发送给模型”，可在任务详情查看原因。请先确认本机引擎支持当前权限模式和沙箱设置，处理后重新发送一次。Agora 不会自动重发，也不会切换到其他模型。

如果看到 AGY 生成回复时返回 HTTP 400（`INVALID_ARGUMENT`），本轮已经启动，可能执行过工具。请先核对已有操作再重新发送。Agora 会停用出错的模型会话，保留其他任务的上下文。错误本身不会被计为交付。

### 让成员直接协作

> 你先写方案，请两位同伴分别核实构建耗时和调度问题。你继续看存储，大家在同一份方案上改，最后只给我共同结论、分歧和实测数据。

Chief、PM 和 Worker 可以在同一物理根目录内直接找人，跨项目用 `项目/成员` 指明对象。模型可亲自完成、临时组队或边做边等。只读任务也可组队，子任务继承只读限制。共享方案按条目和修订号更新，已交付的结果可以直接读取。

> 请审核这段改动，能确定的错误直接修。涉及产品选择的地方留给我决定。

在默认工作区直接说「请只找一位 GPT 和你互审，最后告诉我推荐方案和代价」即可。Chief 可以和一位受邀成员完成复审，也可一次邀请多人审阅同一份草案。若要明确限制全程只读，在 TUI 或网页输入下面的命令。

```text
/run --read-only 先拟一份方案，一次邀请 GPT 和 Gemini 分别评审。复审只发改动和剩余分歧，最后汇总。
```

复审时可以说「第二稿只改了重试策略，请原审阅者核对重复退款风险」。Agora 会带上派单时的修订号，并在读取和汇总时核对材料。草稿已变更或无法确认读过当前稿时，Chief 会收到待核对提示。首审快照和任务内草稿各自计版。短草稿可以随复审任务一起送达，长材料按需读取。需要重新全面检查时可直接提出。

普通咨询和只读评审默认是可选意见。失败会在回执中显示，主任务仍可完成。委派和协作修复默认必须完成。模型通过 `required: true` 标明必需的协作，通过 `wait: false` 选择后台执行。用户明确要求的成员与分工应落实到派单中。

需要独立把关时用 `--review required` 或指定验收人。受邀直接修复的人属于共同作者，不能独立验收同一份交付。

### 设置工作区信任级别

在工作区空闲时从本机运行 `agora trust` 查看当前设置。加上级别即可修改，设置按工作区保存。网页和模型工具不能修改这项设置。

| 本机命令 | 可写范围和检查 |
|---|---|
| `agora trust strict` | 默认。保持项目原有的可写边界，关闭本机脚本检查。 |
| `agora trust trusted` | 同一 Git 仓库内的项目可在工作区根目录执行跨包任务。Codex 写任务允许联网。 |
| `agora trust trusted --checks` | 额外登记根目录中已有的 `test`、`typecheck`、`build`、`verify` 脚本。 |
| `agora trust autonomous` | 工作区内的子项目可使用整个工作区根目录，开启本机检查、跨仓只读咨询与同批写入的自动副本。 |

**只为信任的仓库和操作人开启本机检查。** `agora_check` 在本机运行项目代码，可以执行需要本机套接字的测试。使用临时主目录，检查命令限定为登记过的脚本，项目代码本身仍有本机执行能力。脚本定义变化后需重新登记。同一目标、同一干净提交的成功检查可以复用，`fresh: true` 强制重跑。AGY 保留引擎原生隔离。只读任务始终不给写权限。信任级别不授权推送或部署。

在已登记本机检查的根项目里，普通协作评审可以在临时副本中安装依赖和运行检查。只验证干净、已提交的版本。存在未提交改动时，评审者会看到未验证原因。临时副本在检查结束后删除。显式只读目标、独立验收轮和直接咨询不会启动这些本机脚本。

## 请 Chief 配置工作区

在仓库根目录直接启动 `agora`，按 Enter 描述要求。例如：

> 请查看当前目录，把前端和后端分别交给一个 PM。每个模块配 GPT 和 Gemini 两位 Worker，前端由 GPT 先开发，后端由 Gemini 先开发，另一位独立审核，后续任务轮换。保存并应用配置，先不开发。

也可以用专门的 `agora setup`。不带参数时 Chief 根据目录结构规划团队。直接运行会写入并应用，附加 `--dry-run` 会先展示 YAML。预览后执行 `--apply` 可原样应用最近一份预览，无需再调用模型。如果配置文件已被修改，请重新预览。

```sh
agora setup --dry-run
agora setup --apply
agora model list
```

以下三条命令分别用于不同工作区，任选一条。项目和角色名称可按实际情况调整。

```sh
agora setup "已有仓库按 src/auth 和 src/orders 划分，两位 PM 分别负责登录与订单"
agora setup "新项目先由 main 的 PM 独立开发，暂时不创建 Worker"
agora setup "frontend 和 backend 分别建 web、api 项目，各配 gpt 和 gemini 两个 Worker，交叉审核并轮换，web 首项由 gpt 执行，api 反过来"
```

- 默认文件是工作区根目录的 `agora.config.yaml`。初始化时使用了自定义配置文件的工作区会更新原文件。写入同时更新 SQLite，当前工作区立即可用。配置本身不会创建 Wave。
- Chief 可以增加项目和成员，设置职责、引擎、型号、推理强度和交叉审核。新目录限制在工作区内。普通改配不会删除已使用的项目或重绑已有目录。首次自动生成且从未用过的 `main` 可以被实际模块替换。多个 PM 可以共用一个仓库根目录，用 `focusPaths` 划分职责。
- `agora setup` 通过只读规划轮次生成团队配置。Daemon 校验配置并写文件。并发、审批和隔离策略由本机配置控制。手动锁定的型号和配额耗尽时的重选仍由用户控制。
- 普通项目省略 `pm` 时创建默认 PM。设为 `pm: null` 可由 Chief 直接派单给项目内的 Worker。已有任务的项目可以通过团队重组调整 PM。
- 双模型协作优先使用 `peer`。一位 Worker 开发，另一位只读验收，退回意见直接交给原作者。设置 `rotateRoles: true` 后，每次新派单交换分工，返工时保持原分工。
- 需要正式独立报告时使用 `cross-review`。报告对原交付的结论与报告本身的验收分开记录。收到不通过的报告后，原作者和审核者继续原任务。普通改进建议可以随通过结论一起提交。

### 两人协作，不设 PM

在新建的自开发工作区里，可以直接对 Chief 说下面这段话。

> 把 main 的根目录设为当前仓库，不设 PM。配置 gemini 和 gpt 两名 Worker，分别用 Gemini 和 Codex 的默认型号，采用 peer 模式。让 gemini 实现，gpt 只读验收，先应用配置，不派发任务。

等价的项目配置如下。

```yaml
version: 1
projects:
  main:
    rootDir: .
    pm: null
    workers:
      gemini: { adapter: agy-acp }
      gpt: { adapter: codex-app-server }
    collaboration: { mode: peer, author: gemini, reviewer: gpt }
```

在该工作区的 TUI 或网页中试用以下命令。第一条按项目配置互审。第二条指定一位成员做只读分析。第三条只请求计划意见。

```text
/run "修复一个测试，并补充回归用例" --project main
/run "检查模块依赖并给出建议" --project main --worker gemini --read-only
/consult main "请评估当前计划的风险" --worker gpt
```

## 直接邀请审阅者

Chief 可以直接邀请一人或多人评审。你可以要求只听一位同伴的意见，也可以让 Chief 根据意见修稿、复审并汇总。开启了 `cross-review` 的项目也支持直接咨询。

例如，在对话中说「请直接邀请一位 GPT 6.3 Astra、xhigh 的审阅者，审核 core 的方案，必要时根据反馈再审一轮」。想精确指定材料和型号，可在 TUI 或网页输入以下命令。

```text
/consult core "核对这份方案的并发与恢复设计，列出代码证据和建议" --item design-plan --model gpt-6.3-astra --effort xhigh
```

- `core` 是审阅的项目。把 `design-plan` 换成 council 看板中已有的条目 ID，或省略 `--item`，直接在审阅要求里给出材料或文件路径。
- 不指定成员时创建任务期审阅者，占用一个执行名额。用 `--worker core/gpt` 可以邀请已有成员。指定成员和型号不一致时会提示你调整。省略型号则按成员和项目配置解析。
- 命令行使用 `agora consult core "审阅要求" --model gpt-6.3-astra --effort xhigh`。审阅不创建写锁或 Git 工作副本，也不触发交付后自动发布。
- 开发与验收由两名成员分工时，使用 `peer`。简单实现交给 PM 直接处理即可。

## 让成员直接协作

简单任务可以直接交给 Chief、PM 或指定的 Worker。负责执行的成员都可以找同伴、分工和收集反馈。协作完成后会自动接续，等待期间释放执行名额。项目即使没有 PM，也能让 Worker 协调自己的任务。可以直接对 Chief 说下面这段话。

> 让 front/alice 负责结算页。有接口疑问直接问 back/bob。查清后完成实现和验证，是否再请人评审由 Alice 判断。

同一物理目录下的项目可直接协作。不同根目录之间的定向问答需要在本机启用 `agora trust autonomous`。这个档位还会放宽本机写入范围并启用脚本检查，仅适合信任整个工作区时使用。跨仓问答本身只传问题和回复，不能借此要求对方改代码、转交内部看板或查看私有频道。

## 团队拆分、合并与交接

可以先请 Chief 拟定拆分方案，再用本机 `agora reorg preview` 预览。复杂重组由你发起并确认。

1. 在 TUI 或网页查看重组预览，确认源项目和目标配置后开始。系统暂停向受影响的项目派新任务，等待已有工作、核对、工作副本和跨项目依赖结清。
2. 有历史记录的 PM 默认总结一轮。Chief 安排需要保留的看板条目、契约归属和各目标的入职简报。
3. 确认后切换，原 ID 可以继续使用，成员和会话按新代次启动。重组不会搬运资料文件。切换前可取消并恢复源项目原状态。
4. 日常增减成员、调整模型可以直接告诉 Chief，也可以用 `agora setup`。团队配置中的 `workers` 默认增量更新，明确移除用 `removeWorkers: [helper]`，完整替换用 `replaceWorkers: true` 配合新的 `workers`。临时成员通常在目标结束且无未决事项后退休。保留某人可在任务期间执行 `agora worker promote core core/helper`。

本机命令也可以操作同一份预览。将下例的 `ID` 替换成预览返回的 `reorgId`。

```sh
agora reorg preview '{"kind":"split","sources":["core"],"targets":[{"projectId":"core","rootDir":".","focusPaths":["src"]},{"projectId":"docs","rootDir":".","focusPaths":["docs"]}]}'
agora reorg start ID
agora reorg status
agora reorg inspect_assets ID
agora reorg commit ID
```

需要取消时在切换前执行 `agora reorg cancel ID`。支持的类型为 `split`、`merge`、`rescope`、`relocate`、`reconfigure` 和 `archive`。目标项目使用完整成员模板。只想调整型号或增减成员时请直接使用团队配置。

## 知识、工具和技能

可以直接告诉 Chief「在已发布的共享库里查休假规定，告诉我出处和版本」。自己查询时，在网页的「常用命令 → 搜索知识库」里选范围、输入关键词、点开原文。终端用 `/library search 休假`。这两种查询都不启动模型。

| 范围 | 谁能看到 | 资料位置 |
|---|---|---|
| `shared` 已发布 | 使用同一发布库的工作区和机器 | 本机已同步的 `published` 分支 |
| `project` 项目草稿 | 同一项目根目录的成员，独立工作副本查自己的目录 | `.agora/knowledge/` |
| `local` 本机资料 | 此 Agora 服务上的所有工作区，未发布 | `$AGORA_HOME/commons/knowledge/`，也可用 `AGORA_COMMONS_DIR` 设置其上级目录 |

`search` 默认查已发布知识，空格分隔的词需在同一篇正文中出现。指定 `--project` 可直接搜该项目。`list` 按文件名筛选，`read` 按相对路径打开，两者默认查看项目。项目和本机目录还可放 `tools/`、`skills/<名称>/SKILL.md`，仅供列举和读取。成员使用自己的权限执行脚本。

```sh
agora library search 休假 提前
agora library search 休假 --project main
agora library search 休假 --scope local
agora library list --project main --query lint
agora library read skills/lint/SKILL.md --project main
agora library read knowledge/leave.md --scope shared --ref "$REF"
```

最后一行的 `REF` 取自搜索结果的 `ref`。有引用时，版本变化会要求重新搜索。结果标明命中行、摘录、已查范围与跳过项。没有发布库时仍可显式查项目和本机资料。

### 在多台机器上查同一份定稿

使用**独立的知识仓库**。根目录放一个只有库名的 `library.id`（例如 `team-notes`，各机器沿用同一名称），正文放在 `knowledge/`。由维护者核对后用普通 Git 将定稿提交到 `published` 分支。只放已审文件，避免把草稿或业务仓库的历史合并进去。

每台机器第一次执行下列命令，将 `KB_URL` 设为知识仓库地址。后续更新只需执行最后一行。

```sh
KB_DIR="${AGORA_HOME:-$HOME/.agora}/published"
git clone --no-checkout --single-branch --branch published "$KB_URL" "$KB_DIR"
git -C "$KB_DIR" fetch --prune origin
```

Agora 只读本机已同步版本，查询时不联网。未同步的机器仍能读上次的内容。需交叉核对时，比较两台机器结果中的库名、版本、相对路径和 `contentSha256`。团队的访问与发布权限由知识仓库管理。Remote 只中继查询结果，不托管仓库。

### 从看板选一条正文

让成员用同一看板条目的 `text` 字段共同修订。核对内容后，在本机终端指定工作区和任务，查看条目编号及修订号，再导出所选正文。

```sh
agora board list --workspace "$WS" --task "$TASK"
agora board export "$ITEM" --workspace "$WS" --task "$TASK" --revision 3
```

项目看板将 `--task "$TASK"` 换成 `--project main`，Chief 的讨论看板用 `--scope council`。导出只写标准输出，修订变化时不会输出正文。需要保存时先用临时文件核对，避免重定向覆盖现有资料。发布前检查凭据、本机路径、内部链接与私密内容。已经克隆的历史副本无法靠删除新版文件收回。

## 一个仓库，多个 PM

在 Monorepo 中，先让 Chief 预览分工。它会查看 Git 根目录、pnpm 工作区、包清单、内部依赖和常用构建脚本。独立 Git 仓库各用自己的根目录。下面是一份单仓配置，可由 Chief 生成。

~~~yaml
projects:
  core:
    rootDir: .
    focusPaths: [packages/core, packages/protocol]
  cli:
    rootDir: .
    focusPaths: [packages/cli]
  remote:
    rootDir: .
    focusPaths: [remote]
~~~

- `rootDir` 是默认允许写入的仓库或子目录。单仓多模块要在仓库根目录启动。已有项目保留登记时的根目录，调整职责不会扩大权限。
- `focusPaths` 是相对于该根目录的文件或目录列表，供 Chief 派单和验收使用。一个 PM 可以同时更新本模块、相关包、根目录测试与锁文件。Git 能识别的跨模块改动会附在验收证据中。
- 单个写入者直接使用当前目录。执行纯分析时可选择网页「只读分析」，在 TUI 输入 `/run --read-only 检查包依赖`，或运行 `agora run "检查包依赖" --read-only`。只读任务不占目录写锁，也不创建副本。

**并行开发**。默认共用当前目录，重叠的写入范围排队。独立仓库或互不包含的子目录可同时工作。模型可用 `scopeDir` 缩小写入范围。

启用 `autonomous` 后，如果同一批分工里有多人要写同一个完整仓库，且有并发名额，Agora 会尝试自动创建独立副本。已有未提交修改、Git 状态不合适或目录被占用时按写锁排队。委派时可指定 `worktree: false` 共用目录，或指定 `worktree: true` 强制独立副本。你也可以直接指定。

```sh
agora run "在独立分支验证改动" --project main --worktree
```

互审项目需同时指定 `--worker`。独立副本要求项目根目录是干净、有提交且位于本地分支的 Git 仓库。不满足时会说明原因并停止该请求。

新副本按根目录 `pnpm-lock.yaml` 和仓库内的 `package-lock.json` 安装依赖，跳过安装脚本。成员在各自副本提交改动，Agora 核对提交号和原分支后依次合并。普通任务不要求逐个分支验收。

**合并验证**。同一目标内的普通任务共享同一仓库、分支和合并提交的验证结果。在工作区根目录登记过检查时，优先在临时副本运行 `verify`，其次选 `test`。未登记这两项检查时，由一位成员在独立副本验证。登记的检查失败会交给一位成员修复，新提交需要重新验证。显式要求独立验收时保留逐项审核。目标成功后只回收已合并且干净的自动副本。手动分配的副本和 `/compare` 候选仍由用户或 PM 决定如何整合。

**处理暂停**。依赖准备失败、切换目标分支、出现本地修改或合并冲突时，先查看任务详情和 `agora worktree list`。保留用户改动，修复原因后使用 `agora task resume <taskId>` 和 `agora run --wave <waveId>`。冲突需要先明确解决，再合并和验证。不要强制清理尚未交付的分支。

## 手动初始化与日常命令

`agora` 在交互终端打开组织树，自动启动本机 Daemon。默认按当前目录识别工作区，未声明项目时将当前目录登记为 `main`。已有代码目录可以直接接入，无需移动仓库。用 `--workspace team` 指定稳定的工作区名称，后续命令沿用同一名称。

```sh
agora init --workspace team --config ./agora.config.yaml
agora project add docs ~/projects/docs --workspace team
agora chat "先讨论测试策略，暂不修改文件" --workspace team
agora run "请完成前端和接口联调，验收标准是集成测试通过" --workspace team
agora run "修正文档标题" --project docs --workspace team
agora run "检查文档" --project docs --create-workers docs/editor,docs/check --workspace team
agora attach --workspace team
```

- `chat` 用于讨论和配置，`run` 提交执行目标。显式 `chat` 和设置模型均不创建 Wave。可信工作区的活跃项目共用根目录且无强制验收或互审时，自动输入可直接进入 Chief 执行轮。
- `--create-workers` 在派发前创建明确要求的成员。使用相同 ID 重试不会重复建员。可用 `--command-id <id>` 重放相同的立项请求。
- 需要逐次审批时，在工作区 YAML 的 `runtime` 下设置 `defaultPermissionMode: ask`，再重启空闲的本机服务。重新载入工作区时，显式指定的模式优先于已保存的设置。成员单独指定的模式优先于工作区设置。
- `yolo` 使用引擎的自动模式。引擎仍发出工具请求时，Agora 优先选择「允许一次」。引擎只提供永久授权时不会擅自修改个人设置。只读约束、目录隔离和身份校验独立生效。需要业务判断的问题仍由用户答复。
- 关闭 TUI 只会断开客户端。用 `agora workspace list` 查看工作区，`agora status --wave <id>` 查询结果，`agora run --wave <id>` 继续执行。使用命名工作区时记得加上对应的 `--workspace`。
- 默认数据目录为 `~/.agora`。设置 `AGORA_HOME` 可使用独立的 Daemon、工作区和状态目录。用 `agora daemon stop` 停止空闲服务。重启时从 SQLite 恢复成员、审批、任务、写锁和待重选的模型。

### 长任务和审核

任务不设总轮数或总时长上限。用量、轮次和活跃时长继续统计。调整并发请使用工作区 YAML 的 `runtime.concurrency`。模型配额、依赖超时、手动暂停和取消仍会生效。

~~~yaml
runtime:
  concurrency: { chief: 1, pm: 2, worker: 4 }
~~~

并发限制同时运行的轮次，团队人数可以超过执行名额。PM 亲自执行任务时使用 Worker 名额，协调时使用 PM 名额。等待子任务的成员在当轮结束后释放名额。

| 需求 | 推荐方式 |
|---|---|
| 一个人就能完成 | 直接交给 Chief，或点名 PM、Worker。需要复核时加 `--review required`。 |
| 只审核计划或方案 | 用 `/consult`，由 Chief 直接邀请审阅者。 |
| 一人实现，另一人给出通过或退回的决定 | 用 `peer` 在同一任务上完成开发、验收和返工。 |
| 需要单独交付审计报告 | 用 `cross-review` 或 `review` 预设，由 PM 或无 PM 项目的 Chief 分别验收交付和报告。 |

例如，项目中已有 `main/gemini` 和 `main/gpt` 时，可以对 Chief 说下面这段话。

> 让 main 的 PM 用同一项任务安排 gemini 实现、gpt 只读验收。只需要验收结论。复查聚焦上次阻塞项和新改动，最终版本跑一次完整验证。

执行任务的成员可用 `agora_collaborate(action="delegate", agent="gemini", reviewerWorkerId="gpt", text="实现并验证")` 指定同项目的独立验收人。验收人直接退回原作者，意见进入下一轮。若相同版本、交付类型、证据和检查结果连续两次被退回，任务自动暂停。补充方向后在任务卡中恢复，或执行 `agora task resume <taskId>`。交付变化后仍可继续迭代。自动合并仍需验证合并后的版本。

在 `yolo` 下，Codex 对内置 Agora 桥接服务的协作、上下文、看板、查阅资料、登记检查和交付工具自动授权。工具仍受当前任务范围和本机信任设置约束。只读轮次不授权提交。提交仍需持有该任务的目录写锁。受限环境中的 Unix 套接字测试若报 `listen EPERM`，应记录受限项并在本机复验，不能把它算作通过。发布前可用自开发模式的「升级」在独立目录跑完整测试。

多人比较时，`/compare` 默认由各成员只读提出方案，收齐后由 PM 或 Chief 汇总。需要隔离实现时加 `--worktrees`。可用 `--quorum any` 接收首个通过的结果，或用 `--quorum count --threshold 2` 等待两个结果。其他任务仍在等待的分支不会因本组达标被取消。`/plan-exec` 通过计划和执行两个任务接力。加 `--approve-plan` 时，只有已独立验收的具体计划版本才能提交用户审批，改版后需重新批准。

## 工作区和模型

成员模型面板分别显示请求、当前绑定和引擎确认。未开会话或引擎尚未确认时会显示“暂无确认”。`/consult` 通过模型目录解析型号和推理强度，遇到同名选项请同时传入 `--adapter`。

模型选择以界面、命令参数和协作请求中的 `members` 为准。用自然语言指定型号时，Chief 负责把要求写入派单。运行时不会根据正文中偶然出现的型号改绑成员。需要锁定选项时请使用模型面板或 `/consult --model`。

网页和 TUI 从本机 Codex、AGY 读取可用模型。先选引擎，再选型号和思考强度。确认前可核对完整的模型 ID。AGY 将不同强度列为多个 ID 时，选择器会将它们合并成一项，并按所选强度提交对应的原始 ID。

- 网页打开「模型」→「更换型号」。可以按名称或 ID 搜索、刷新列表、手动输入，或选择「跟随预设」。在「引擎与角色预设」里可分别配置 Codex、Gemini、Chief、PM 和 Worker。
- TUI 按 `3` 选成员，再按 Enter 或点击「更换型号」。按 `p` 后点预设或按对应数字。输入文字筛选，↑↓ 选择型号，←→ 调整强度，Tab 切换引擎，Enter 保存，Esc 取消。Ctrl+R 刷新，Ctrl+E 手动编辑。
- 只给一次审阅选模型时，网页打开「常用命令」→「直接邀请审阅者」，或在 TUI 选中项目成员后按 `c`。选好模型再填写审阅要求，团队预设保持不变。
- 命令行可运行 `agora model catalog` 查看型号和支持的强度，追加 `--refresh` 重新查询。`agora model list` 显示成员当前绑定。

预设写入工作区的 `agora.config.yaml` 或初始化时给定的 `--config` 文件。「跟随引擎」清除角色的型号覆盖。给 Chief 改型号不需要先发消息，也不创建模型会话。引擎列出的型号仍受账号权限和实时配额限制。

| 作用范围 | 引擎 | 初始型号 | 思考强度 |
|---|---|---|---|
| Chief、PM | Gemini / AGY | `gemini-4-neon-xhigh` | `xhigh` |
| Worker | Codex | `gpt-6.2-sol` | `max` |

引擎和角色可以分别配置。只填写引擎时，继承该引擎的型号与思考强度。成员从高到低使用显式选择、成员配置、项目配置、角色预设、对应引擎预设。选择「跟随预设」或运行 `agora model inherit <成员 ID>` 可撤销手动选型。只安装一种引擎时，未指定引擎的角色使用已安装的引擎。明确配置的引擎不可用时，系统会要求重选。

```yaml
engines:
  codex: { model: gpt-6.2-sol, effort: max }
  gemini: { model: gemini-4-neon-xhigh, effort: xhigh }
chief: { adapter: agy-acp }
defaults:
  pm: { adapter: agy-acp }
  worker:
    default: { adapter: codex-app-server }
projects:
  web:
    rootDir: ./frontend
    pm:
      adapter: codex-app-server
      effort: high
      fallbacks:
        - { adapter: agy-acp, model: gemini-4-neon-xhigh, effort: xhigh }
    workers:
      editor: { adapter: codex-app-server }
      reviewer: { adapter: agy-acp }
  api:
    rootDir: ./backend
```

项目目录相对配置文件。上例的 `web/editor` 使用 Codex，`web/reviewer` 使用 Gemini。没有 Worker 的项目可以直接由 PM 交付。项目增删和分工变化通过 `agora setup` 或团队命令提交。编辑型号不会重新创建项目。

```sh
agora model default
agora model default codex gpt-6.2-sol --effort max
agora model default gemini gemini-4-neon-xhigh --effort xhigh
agora model default chief agy-acp
agora model default pm agy-acp
agora model default worker codex-app-server
agora model list
agora model set web/pm codex-app-server gpt-6.2-sol --effort high
agora model backup web/pm 1
agora worker add web web/tester
agora worker pause web web/tester
agora worker resume web web/tester
```

切换模型会结束空闲的原会话。正在运行的轮次使用原模型直至结束，新会话从已保存的任务和交付记录继续。跨引擎不传递原生会话 ID。

**配额耗尽或模型不可用**时显示受影响的成员、原因、原模型和有序备用列表。即使配置了备用模型，系统也会等待用户重选，不自动退避重试或静默降级。使用 `model set` 指定型号或 `model backup` 选择序号（从 1 开始）。确认返回的 `from`、`to`、`reason` 和 `resumeWaves` 后，继续原 Wave。

## Remote 网页控制

任务页优先展示活跃项，每页最多 200 项。点“加载更多任务”可查看更早的记录。网页断线重连后会重新同步状态。写操作按请求 ID 在本机保存回执，结果未确认时先检查任务状态，避免重复派单。


1. 在本机项目目录启动 `agora`，点顶栏「Remote」再点「开启分享」。键盘可按两次大写 `R`。每个 TUI 独立选择，初始状态均为关闭。
2. 在 [Agora Remote](https://agora.ddwe.net) 登录。桌面端在顶部选择会话。手机端点左上角切换成员，点右上角打开「工作区概览」，可切换会话、查看完整模型名和思考强度、升级或退出登录。对话、任务、模型、团队预览、消息、历史、答复、审批及工作区命令都由本机执行。
3. 在 TUI 中关闭分享或退出该 TUI，浏览器就不再能访问该会话。已提交的本机任务继续运行。临时断网期间，只要仍处于分享状态，TUI 会尝试重连。浏览器退出登录会关闭对应的网页连接。

手机回车换行，点发送按钮提交。桌面端 Enter 发送、Shift+Enter 换行。对话显示成员消息，工具日志和思考片段不会进入正文。流式草稿在收到定稿时原位收束。

网页和 TUI 都支持 Markdown 对话和历史记录，包括标题、强调、引用、列表、链接、代码块和表格。网页可一键复制代码，长代码和宽表格可单独左右滑动。终端会按窗口宽度换行，过宽的表格会按字段显示。原始 HTML 以文本显示，网页中的外部图片以链接显示。

只向可信的服务分享。登录者可读取已分享的输出、调度本机任务和处理审批。中继会处理明文应用消息，传输使用 TLS。请用独立长密码。开启远程访问、管理本机服务及登记工作区外的目录均在本机完成。

### 自行部署

`remote/` 是独立的 Node 服务。以下命令在本地生成私有的 `~/.agora/remote.key`，并把浏览器账号、密码校验值和配对密钥摘要写到仓库外。凭据不随源码发布。保留配对文件并重新运行即可更改登录口令。

```bash
umask 077
read -r -p '用户名 ' login
read -r -s -p '密码 ' password
printf '\n'
printf '%s\n%s\n' "$login" "$password" | node remote/provision.mjs > "$HOME/agora-relay.json"
unset login password
```

将 `remote/` 的部署文件和单独的校验文件安全传到中继主机。将校验文件放在构建目录外，确保容器内的 UID 1000 仅可读取它。在中继主机的部署目录下启动。要支持自开发升级，请把 `remote/` 的内容放在 `/opt/agent-agora`。

```sh
export AGORA_AUTH_FILE=/etc/agent-agora/remote.json
export AGORA_ORIGIN=https://agora.ddwe.net
docker compose -p agent-agora up --build -d --force-recreate
```

容器端口映射到主机 `127.0.0.1:12212`。在同一主机的 [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/) 为该域名添加指向 `http://127.0.0.1:12212` 的应用路由。自建域名时同步修改 `AGORA_ORIGIN`，本机启动 TUI 前设置 `AGORA_REMOTE_URL=wss://你的域名/agent`。本机与浏览器都不需要开放入站端口。

## 交互与恢复

在支持 SGR 鼠标事件的终端里，`agora` 默认开启鼠标操作。点击左侧成员查看对话，窄窗口可先点「成员」。滚轮在成员列表中切换成员，在右侧浏览内容。点击「最新」回到实时输出。

| 界面操作 | 快捷键 | 行为 |
|---|---|---|
| 点击输入框或「对话」 | Enter 或 i | 输入目标，让 Chief 处理，或用 `@` 指定成员 |
| 点击底部「任务」 | r | 输入执行目标 |
| 点击「消息」 | m | 给当前成员补充指令。编辑时切换视图仍保留原收件人 |
| 点击「配置」 | t | 让 Chief 预览团队配置，可留空自动分析目录。核对后点击「应用配置」再发送 |
| 点击上方「对话」「任务」「模型」 | 1 / 2 / 3 或 Tab | 切换视图。点击任务查看执行人和验收要求，点击型号按钮选择模型 |
| 滚轮、「历史」「最新」 | ↑ / ↓、PgUp / PgDn、h、End | 切换成员、翻页、加载历史、回到最新 |
| 点击提示或「详情」 | f | 展开待处理事项 |
| 点击审批选项 | a / s / d | 批准一次、会话内批准、拒绝 |
| 点击「回答问题」 | b | 回复当前业务问题 |
| 点击顶栏「Remote」 | R | 打开分享面板，再按 R 切换当前会话的远程访问 |
| 点击「模型」中的「预设」 | p | 编辑引擎和角色的默认型号、思考强度 |
| 点击「命令」 | / | 例如 `/model list`、`/task pause task-123`、`/changes --project web` |
| 点击输入文字、「发送」「取消」 | ← / →、Enter、Esc | 定位光标、发送、放弃编辑。Ctrl+U 清空输入 |
| 点击顶栏「帮助」「退出」 | ?、q | 查看快捷键、退出界面。后台任务继续运行 |

在任务详情中点击「暂停任务」或「恢复任务」，或在模型视图中选择备用模型，都会先填入对应命令。确认内容后点击「发送」执行，按 Esc 可取消。

要用终端原生方式选取和复制文字，在浏览状态按 `v` 关闭鼠标接管，再按一次恢复。也可用 `agora --no-mouse` 启动纯键盘模式。建议终端至少 80 列 × 24 行，最小 40 列 × 13 行。

成员忙碌时先尝试在当前轮补充指令，引擎不支持时留到下一轮。模型选择、业务输入或审批需要人工处理时，先处理提示，再继续原目标。多个问题可用 `agora answer <inputId> '{"questionId":["answer"]}'` 一起答复。

| 退出码 | 处理方式 |
|---|---|
| 0 | 已完成，可查看交付物及版本 |
| 1 | 失败或无法继续，查看 `reason`。未派单的目标会报告 `no_tasks` |
| 2 | 需要输入、重选模型、处理暂停或核对执行结果 |
| 3 | 必选任务完成，部分可选任务未完成 |
| 130 | 用户取消 |

任务已结束但没有交付物时，查看文件变化和审批结果，再决定是否执行 `agora task retry <taskId>`，随后执行 `agora run --wave <waveId>`。停机结果未知时使用 `agora reconcile` 核对，不能用普通重试代替。可用 `task pause|resume|cancel` 操作任务，或 `cancel <waveId>` 取消整个目标。

## 本地交付

```sh
agora changes --project web
agora commit src/app.ts src/app.test.ts --message "Update form validation" --project web
agora worktree list --project web
agora worktree merge <worktreeId>
```

本地提交和向当前工作分支合并默认允许。提交只处理明确列出的文件，保护其他暂存内容。工作副本合并前检查分支、写锁和目标目录已有改动。要合并的工作副本应在 Wave 结束前合并，合并后验收新版本。产物验收和 Git 合并分别记录。推送远端、创建 PR、覆盖或丢弃用户改动仍需用户明确授权。原生工具授权遵循工作区或成员的权限模式。

工作区、任务调度和交付流程见 [系统架构](docs/ARCHITECTURE.md)。

## 用 Agora 开发 Agora

用已安装的 Agora 管理源码目录。先在 AgentAgora 仓库根目录运行 `agora help`，检查第一组命令中是否有 `--self-dev`。如果还没安装，请先按[启动](#启动)一节构建并解压本机发布包，把解压目录下的 `bin` 加入 `PATH`。

### 首次启动与再次进入

第一次创建开发分支时运行 `git switch -c dev/agora`。如果分支已经存在，运行 `git switch dev/agora`。当前已在该分支时可以跳过这一步。

在仓库根目录运行以下命令。第一次和以后启动都用同一条命令。

```sh
agora --self-dev
```

首次启动会自动创建 `agora.dev.yaml`，该文件已被 Git 忽略，无需预先创建或传入 `--config`。再次启动会复用已有配置。顶栏应显示 `agora-dev`。首次只看到 Chief 和 `main/pm` 是正常的，团队分工会在应用配置后出现。

如果有多个源码副本，为每个副本取不同的工作区名，例如 `agora --self-dev --workspace agora-lab`。后续进入该副本时沿用同一个名称。

自开发建议采用 `trusted`。首次进入后，在本机另一个终端运行以下命令。第一条会登记本仓库的本机检查脚本。如果只需要跨包写入和联网，可省略 `--checks`。

```sh
agora --workspace agora-dev trust trusted --checks
agora --workspace agora-dev trust
```

保持单个 `main` 项目就能开始。在输入框描述一个小改动，Chief 可以直接修改和测试。需要第二意见时点名已有的 Worker，或让 Chief 临时邀请一位审阅者。需要长期按模块分工时再配置团队。

### 配置团队并连接 Remote

1. 按 `p` 核对各角色的模型和思考强度，按 Esc 返回。
2. 按 `t` 或点击「配置」，输入分工要求，点「预览」。核对后点「应用配置」，确认发送。
3. 在浏览状态按两次大写 `R`，或点击「Remote」再点「开启分享」。看到「Remote 在线」后，保持 TUI 运行，在 [Agora Remote](https://agora.ddwe.net) 登录并选择 `agora-dev`。如果显示「未配对」，见 [Remote 网页控制](#remote-网页控制)。

也可以先开启分享，再从网页配置团队。下面是一份分工示例。

> 这是一个 pnpm Monorepo。请让 core、cli、remote 三位 PM 共用仓库根目录，分别负责 packages/core 与 packages/protocol、packages/cli、remote。用 focusPaths 标记职责。单个改动可跨包更新 tests 和锁文件。独立需求可分配给多位 PM 并行执行。先预览配置，不修改业务代码。

核对预览中的根目录和分工。应用后可先用只读任务检查依赖，再尝试跨包修改。已有团队如果按包子目录限定了权限，可以从同一源码根目录用新的工作区名预览仓库级分工。

### 升级后继续工作

在 `agora --self-dev` 启动的会话里，点击网页的「升级」。手机从右上角「工作区概览」进入。TUI 的 Remote 面板也提供升级按钮。配置部署目标后，面板默认选中「完整升级」，需要点击「开始完整升级」才会执行。

| 范围 | TUI | 仓库根目录下的命令 | 测试通过后的动作 |
|---|---|---|---|
| 完整升级 | `/upgrade full` | `agora upgrade --full` | 提交并推送代码，部署 Remote 和网页，更新本机并续跑 |
| 仅升级本机 | `/upgrade local` | `agora upgrade --local` | 安装本机发布包并接回原工作区 |
| 仅部署远端 | `/upgrade remote` | `agora upgrade --remote` | 用当前源码更新容器和网页，保留本机进程和 Git 状态 |

TUI 的 `/upgrade` 按面板默认选择执行。未配置部署目标时仅支持本机升级。命令行不带参数的 `agora upgrade` 始终只升级本机。由正在执行任务的模型发起时，追加 `--background` 后结束当前轮次，避免双方互相等待。

#### 交付成功后自动完整升级

默认关闭。在升级面板点「开启」并确认，或在自开发 TUI 输入 `/upgrade auto on`。这会授权当前工作区后续符合条件的任务自动提交并推送到指定的 GitHub 分支，随后部署远端并更新本机。设置跨重启保留，仓库、工作区或部署目标变化后需要重新开启。用 `/upgrade auto off` 关闭。仅想用一次时，在网页选择「执行任务」并勾选「交付成功后升级」。

只处理从本次自开发 TUI 或其网页提交的新任务，包括对话中实际派单的任务。任务开始时工作区应干净，起点应与发布分支同步。交付成功、有源码变化且未出现并行提交任务时才会尝试升级。聊天、只读分析、暂停、等待处理、部分成功和失败都不会触发发布。中途退出 TUI 后已提交的任务仍可执行，完成后可手动升级。

```sh
agora upgrade auto status --workspace agora-dev
agora upgrade auto on --workspace agora-dev
agora upgrade auto off --workspace agora-dev
```

#### 本机登记部署目标

在仓库外创建 `$AGORA_HOME/deploy.json`，默认在 `~/.agora`，文件权限设为 `600`。下例中的路径、SSH 别名、域名和 GitHub 地址需替换为实际值。仓库地址应与 `origin` 的获取和推送地址一致。

```json
{
  "source": "/path/to/AgentAgora",
  "ssh": "agora-prod",
  "site": "https://agora.ddwe.net",
  "repository": "https://github.com/example/AgentAgora.git",
  "branch": "main"
}
```

请先按[自行部署](#自行部署)启动中继，使用服务器目录 `/opt/agent-agora`、Compose 项目 `agent-agora`、服务 `remote` 和仓库外的 `/etc/agent-agora/remote.json`。SSH 需要可非交互连接、已确认主机密钥并能在部署目录及其父目录写入。服务器需要 Bash、Docker Compose、flock 和 curl。Git 使用本机已有授权。登录凭据、配对密钥、SSH 私钥都不要写入配置或仓库。

只为可信源码和可信操作人开启自开发分享。完整升级会发布当前分支中尚未推送的提交，以及工作区中未忽略的源码改动。发布前检查新增历史、待发布文件和常见私密内容，拒绝覆盖已有暂存、远端分叉和强制推送。扫描无法识别所有敏感信息，请将私人文件放在仓库外。普通分享没有升级权限，网页不能指定服务器、仓库、分支或发布包路径。

#### 验证与恢复

升级进程在临时源码副本运行类型检查、单元测试、回归测试和远端联调测试。远端先构建候选镜像并测试启动。完整升级推送成功后，若本机构建有变化，后台会等待各工作区的当前轮次结束，备份数据库并验证本机候选版本。切换容器后会从公网核对版本和网页文件，再激活本机版本。相同的本机构建会跳过重启。切换自检失败会尝试恢复原服务，已经推送到 GitHub 的提交会保留。

原本开启的分享会随本机受控重启恢复。网页版本变化时，浏览器自动刷新，尝试接回原会话、成员和草稿。不会重发操作。登录有效期为 8 小时，账号或配对设置改变后需要重新登录。主动关闭分享后不会自行开启。待审批、待重选和执行结果未知的任务保留处理入口。原生模型上下文能否续接取决于引擎。电脑关机时任务无法转到服务器执行。

```sh
agora --version
agora upgrade status
agora upgrade status --json
```

详细日志在 `$AGORA_HOME/upgrade.log`。升级进程异常中断时，重新运行 `agora upgrade` 先恢复未完成的事务。也可用 `agora upgrade --package <本机发布包.tar.gz>` 安装自行验证的可信发布包，该方式跳过源码构建和测试。

### 单独测试开发版

改动期间先跑相关测试，例如 `pnpm exec vitest run packages/mcp-server/src/__tests__/peer-review.test.ts`。离线比较各角色工具说明和调用结果可运行 `pnpm build && node scripts/benchmark-baseline.mjs --out tmp/benchmark.json`。`docs/benchmarks/v011-tools.json` 保留 v0.11 的对照样例。字符数衡量工具说明长度，模型用量以实际会话为准。

工作区依赖已安装时，可让受限 Worker 跑 `pnpm verify:worker`。它会临时隔离测试配置，完成类型检查、构建和可移植的单元测试，并列出仍需宿主机运行的部分。输出中的 `PARTIAL` 只说明局部验证通过。

最终版本在宿主机执行以下命令。完整验证共用一次构建，覆盖类型检查、全部离线单元测试、回归和 Remote。升级流程在独立目录执行同一组检查。需要真实模型调用的在线探测保持单独启用。

```sh
npm --prefix remote ci --ignore-scripts
pnpm verify
```

测试开发版时给它独立的数据目录和临时项目。这样正在管理开发的稳定版与被测试的版本各自使用自己的 Daemon 和 SQLite。

```sh
pnpm build
cli="$PWD/packages/cli/dist/bin.js"
trial="$(mktemp -d)"
mkdir "$trial/app"
(cd "$trial/app" && AGORA_HOME="$trial/state" node "$cli" --workspace smoke)
AGORA_HOME="$trial/state" node "$cli" daemon stop
```
