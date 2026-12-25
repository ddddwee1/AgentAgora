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

终端和网页里直接输入即可。默认发给当前选中的成员，初始选中 Chief。成员空闲时开始新对话或任务，执行中输入框会提示「补充本轮」。发送时由后台判断是否追加到正在执行的轮次，输入 `@成员` 可临时改变收件人。命令行用 `agora auto`，默认发给 Chief。

```sh
agora auto "修复窄屏列表滚动并补一个测试"
agora auto "只分析依赖关系" --read-only
agora auto "修改后请另一人复核，最后汇总结果" --project main
agora auto "更新快速入门" --chief
```

- Chief 空闲时先只读处理普通消息。问答无需立项或占用写锁。需要改文件时，Chief 可以给自己派单，拿到写锁后再动手，也可以直接找成员。
- 想让 Chief 在工作区根项目立即开工，可用 `agora auto "更新快速入门" --chief`，省去一轮分派。其他目录用 `--project` 选择项目，追加 `--worker` 可指定执行人。
- TUI 和网页都能输入 `@main/gpt 请检查这个实现` 或 `/auto --read-only 检查依赖`。同名成员要带项目名。成员空闲时直接接任务，忙碌时收到补充指令。只读请求不会插入正在执行的写任务。网页可点 `@` 选人、点「只读」限制写入、点 `/` 找命令。手机回车换行，点发送才提交。
- 选项写错、缺少值或命令不存在时，Agora 直接报错并提示最接近的写法，不会执行。消息里含有 `--` 开头的词时请加引号，或把消息放在单独的 `--` 之后，例如 `agora auto -- --force 有什么影响`。终端和网页按原样发送消息，保留空格和引号，选项写在消息前面或整行末尾。
- 评审结束后，Chief 会先说明建议、实际影响和目前需要你决定的事。方案末尾单列的「技术细节」默认收起。网页点击展开，终端在对话页按 `o` 或点「全文」切换。遇到把问题放在后面的长方案，界面会标明「待决定项摘录」，可随时查看原文。展开内容不会代表你批准方案。
- 需要核对每位评审者的原始意见时，在任务详情中点「查看交付」，或运行 `agora task report <taskId>`。读取已有交付不会启动模型。
- 任务页显示活动时间、等待原因、已识别的改动和最近检查。用量按引擎统计已结束轮次的实际报告，输入、缓存输入和输出分列。缓存输入可能已计入总输入，未报告的用量保持未知。

任务默认自动交付。最终回答、可识别的 Git 变更和检查结果会进入任务记录。交付成功表示任务已完成，独立评审意见另看对应成员的原文。阻塞、执行失败、检查失败和缺少交付内容仍会提示处理。

AGY 新建和恢复会话时直接加载 Agora 按角色提供的工具定义，其他 MCP 服务沿用原本的加载方式。

AGY 或 Codex 自动升级后，只要协议和所需权限能力仍然兼容，就可以继续使用，无需同步更新 Agora。`agora doctor` 显示本机安装情况和平台支持，版本号仅用于诊断。新建和恢复会话时会自动检查协议与沙箱设置，不额外发送模型消息。

如果任务提示“本轮未发送给模型”，可在任务详情查看原因。请先确认本机引擎支持当前权限模式和沙箱设置，处理后重新发送一次。Agora 不会自动重发，也不会切换到其他模型。

AGY 的配额耗尽通知无论单独返回，还是接在半截正文之后，Agora 都会暂停并提示重新选模型，已写出的正文保留。只有明确选定后才切换。

如果看到 AGY 生成回复时返回 HTTP 400（`INVALID_ARGUMENT`），本轮已经启动，可能执行过工具。请先核对已有操作再重新发送。Agora 会停用出错的模型会话，保留其他任务的上下文。错误本身不会被计为交付。

### 让成员直接协作

> 你先写方案，请两位同伴分别核实构建耗时和调度问题。你继续看存储，大家在同一份方案上改，最后只给我共同结论、分歧和实测数据。

工作区内的 Chief、PM 和 Worker 可以直接找人，跨项目用 `项目/成员` 指明对象。只读任务也可组队，子任务继承只读限制。共享材料有修订号，收到回复会自动继续。

> 请审核这段改动，能确定的错误直接修。涉及产品选择的地方留给我决定。

在默认工作区直接说「请只找一位 GPT 和你互审，最后告诉我推荐方案和代价」即可。Chief 可以和一位受邀成员完成复审，也可一次邀请多人审阅同一份草案。若要明确限制全程只读，在 TUI 或网页输入下面的命令。

```text
/auto --read-only 先拟一份方案，一次邀请 GPT 和 Gemini 分别评审。复审只发改动和剩余分歧，最后汇总。
```

复审时可以说「第二稿只改了重试策略，请原审阅者核对重复退款风险」。Agora 会带上派单时的修订号，并在读取和汇总时核对材料。草稿已变更或无法确认读过当前稿时，Chief 会收到待核对提示。首审快照和任务内草稿各自计版。短草稿可以随复审任务一起送达，长材料按需读取。需要重新全面检查时可直接提出。

方案、评审结论和待决定事项直接在对话中说明。需要看细节时可以说「展开第 2 步」或「在这里显示完整方案」。Chief 和普通执行成员都能按需把 Markdown 文档保存在项目根目录的 `.agora/artifacts/`，供成员交接。换模型或会话后可以说「请按上次的验收记录继续」。不同项目分属不同仓库时，请说明项目名。

同一项目的成员从独立工作副本也能读到这些文件。文档保留在本地，新建的产物目录默认由 Git 忽略。修改稿另存新文件，旧稿保留。显式只读请求不会创建文档。AGY 自身的产物目录仅供当前模型会话内部使用。

普通对话中，向多人询问（`ask`）会直接返回各自的答复。要求评审（`review`）时，同轮邀请的意见会一起交给 Chief 汇总一次。可直接点名同一仓库下不同项目的成员。评审者失败会留下记录，Chief 仍可根据其他人的意见继续。需要某位成员必须完成评审时，请明确说明。

模型发起咨询、评审或委派时可以直接指定新成员和型号。Agora 同时创建临时成员与任务并返回任务编号。请求失败会整体回滚，单独留言不会创建成员。

咨询和只读评审默认可选，委派和修复默认必需。你点名的协作应落实到派单中。独立的必需任务分开派发，哪一批先完成就先处理。要一起收齐的工作可以放在同一批，或明确要求联合验收。支线等你答复时，其他分支可继续工作，最终交付仍要等必需的结果。负责人已完整读过并确认处理的结果不会再触发一轮总结。

任务编号表示已派单，实际开始执行后才显示执行中。同一目标的成员可以直接给正在工作的同伴发消息。空闲成员在后续轮次收取。同一项目内可互读已交付报告、共享构建包，不用你转发。成员遇到问题先找委派人，必要时可再咨询同伴。需要你决定的事会单独提问。

实现者可以直接请同伴先审稳定部分，发现阻塞问题就通知对方。复审可以关联上次任务，聚焦修复、受影响的范围和遗留问题。实现者可接续原会话，独立评审使用新会话。可以这样发给 Chief。

> 前端和后端按接口约定并行开发。接口稳定就请 GPT 只读复核，问题直接发给实现者。修复后请原评审者只看改动和遗留风险，最后一起验收。

### 工作区与工具权限

**只在你信任的工作区内运行 Agora。** 默认使用 `yolo`，执行成员可以在授权目录内跨包修改和构建。要让整个工作区只读，在配置文件的 `runtime` 中设置 `defaultPermissionMode: plan`。单次只读用 `--read-only`。

两种模式下，Chief、PM、Worker 和审阅者都可以联网核实资料和检查获准的远端环境。Codex 在文件沙箱内联网。AGY 的终端沙箱支持网页访问，SSH 等命令可能需要单次沙箱外执行。Agora 会提示模型首次就申请，默认 `yolo` 可自动批准。此时命令使用本机账号权限。

只读会话申请在沙箱外执行命令时，能确认只做查询的命令（如 `ls`、`rg`、`git status` 和普通的 `ssh`）自动批准，其他命令等你决定。5 分钟无人处理即拒绝，本轮后续的同类申请也直接拒绝，不再逐个等待。工作区设为 `plan` 时，引擎的每项申请都等你决定。`ssh` 在服务器上执行的内容无法从本机判断，远端只读操作还应使用只有查询权限的远端账号。

引擎沙箱里的命令不能代替你操作 Agora。`agora` 每次连接 Daemon 时，会在 `~/.agora/operator/` 创建一个一次性文件，证明自己有权写入这里，而沙箱不允许写入。在沙箱里运行 `agora` 会被拒绝并说明原因。获准在沙箱外执行的命令和已登记的检查脚本使用本机账号权限，不受此限制。项目目录不要包含 `~/.agora`，否则写任务也能写入它。

终端和网页用浅色虚线分隔同一轮的连续进度和最终答复。普通换行、代码块和流式分片保留在同一段中。

首次打开工作区时，系统登记根目录 `package.json` 中的 `test`、`typecheck`、`build` 和 `verify` 脚本。只在调用检查或验证合并结果时运行。用 `agora checks` 查看清单，检查过新增或变更的脚本后，在工作区空闲时用 `agora checks refresh` 重新登记。网页和模型不能刷新清单。

Python 或 Shell 项目可以把固定检查脚本放在 `.agora/checks/`，例如 `smoke.py` 和 `full.sh`。本机确认内容后执行 `agora checks refresh`，再用 `agora checks` 确认名称。脚本由 `python3` 或 `/bin/sh` 运行，工作目录是项目根目录，使用临时主目录。脚本能在本机执行项目代码，只登记你信任的内容。改动后须重新登记。

可以告诉成员「先跑 smoke.py，小样通过再后台跑 full.sh，等待期间处理其他任务」。长检查结束会自动接续。执行成员可以按需读取最近的日志，不必重复执行。项目脚本每次实跑。`package.json` 检查仅在同一目标、同一干净提交且记录的运行环境一致时复用成功结果，可要求 `fresh: true` 重跑。推送、创建 PR 和部署仍需要用户授权。

在已登记本机检查的根项目里，普通协作评审可以在临时副本中安装依赖和运行登记的 `package.json` 检查。只验证干净、已提交的版本。存在未提交改动时，评审者会看到未验证原因。临时副本在检查结束后删除。显式只读目标和直接咨询不会启动这些本机脚本。

## 请 Chief 配置工作区

在仓库根目录启动 `agora`，按 Enter 描述要求。

> 查看当前目录，把前端和后端分别交给一个 PM。每个模块配 GPT 和 Gemini 两位 Worker。先保存并应用配置，不开发。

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
agora setup "frontend 和 backend 分别建 web、api 项目，各配 gpt 和 gemini 两个 Worker"
```

- 默认文件是工作区根目录的 `agora.config.yaml`。初始化时使用了自定义配置文件的工作区会更新原文件。写入同时更新 SQLite，当前工作区立即可用。配置本身不会创建 Wave。
- Chief 可以增加项目和成员，设置职责、引擎、型号、推理强度。新目录限制在工作区内。普通改配不会删除已使用的项目或重绑已有目录。首次自动生成且从未用过的 `main` 可以被实际模块替换。多个 PM 可以共用一个仓库根目录，用 `focusPaths` 划分职责。
- `agora setup` 通过只读规划轮次生成团队配置。Daemon 校验配置并写文件。手动锁定的型号和配额耗尽时的重选仍由用户控制。
- 空工作区只创建 Chief 和空的 main 项目。显式新建项目时省略 `pm` 会创建 PM，用 `pm: null` 跳过。之后可以让 Chief 给现有项目增设 PM，成员和历史会保留。调整已有 PM 仍通过团队重组进行。
- 使用 `--project` 时优先交给项目 PM。没有 PM 时，唯一的活跃 Worker 直接接手，零名或多名 Worker 时由 Chief 负责。用 `--worker` 可点名，用 `--chief` 可指定 Chief 自办。独立副本需要 PM 或明确的 Worker。
- 开发和评审的分工随每条消息指定，团队配置只保存项目和成员设置。

### 两人直接协作，省略 PM

在新建的自开发工作区里，可以直接对 Chief 说下面这段话。

> 把 main 的根目录设为当前仓库，不设 PM。配置 gemini 和 gpt 两名 Worker，分别用 Gemini 和 Codex 的默认型号。先应用配置，不派发任务。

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
```

在该工作区的 TUI 或网页中试用下面几种说法。

```text
请 main/gemini 修复一个测试，并请 main/gpt 独立评审。
/auto "检查模块依赖并给出建议" --project main --worker gemini --read-only
/consult main "请评估当前计划的风险" --worker gpt
```

## 直接邀请审阅者

Chief 可以直接邀请一人或多人评审。你可以只听一位同伴的意见，也可以让 Chief 根据意见修稿、复审并汇总。

例如，在对话中说「请直接邀请一位 GPT 6.3 Astra、xhigh 的审阅者，审核 core 的方案，必要时根据反馈再审一轮」。想精确指定材料和型号，可在 TUI 或网页输入以下命令。

```text
/consult core "核对这份方案的并发与恢复设计，列出代码证据和建议" --item design-plan --model gpt-6.3-astra --effort xhigh
```

- `core` 是审阅的项目。把 `design-plan` 换成 council 看板中已有的条目 ID，或省略 `--item`，直接在审阅要求里给出材料或文件路径。
- 不指定成员时创建任务期审阅者，占用一个执行名额。用 `--worker core/gpt` 可以邀请已有成员。指定成员和型号不一致时会提示你调整。省略型号则按成员和项目配置解析。
- 命令行使用 `agora consult core "审阅要求" --model gpt-6.3-astra --effort xhigh`。审阅不创建写锁或 Git 工作副本，也不触发交付后自动发布。

## 让成员直接协作

简单任务可以直接交给 Chief、PM 或指定的 Worker。负责执行的成员都可以找同伴、分工和收集反馈。协作完成后会自动接续，等待期间释放执行名额。项目即使没有 PM，也能让 Worker 协调自己的任务。可以直接对 Chief 说下面这段话。

> 让 front/alice 负责结算页。有接口疑问直接问 back/bob。查清后完成实现和验证，是否再请人评审由 Alice 判断。

不同仓库之间可以直接向已有成员提问。跨仓问答只传问题和回复，不能借此要求对方改代码、转交内部看板或查看私有频道。

## 团队拆分、合并与交接

可以先请 Chief 拟定拆分方案，再用本机 `agora reorg preview` 预览。复杂重组由你发起并确认。

1. 预览列出目标配置、看板条目和阻塞项。可在计划的 `allocation` 里附上要带走的看板条目 `boardCarryovers` 和项目交接说明 `onboardingBriefs`。预览期间成员照常工作。
2. 确认切换时会再检查配置、在途任务、待核对结果和未合并的副本。切换成功后按新代次启动成员，资料文件留在原处。重组本身不调用模型。
日常增减成员和调整模型可以直接告诉 Chief，也可以用 `agora setup`。`workers` 默认增量更新，移除用 `removeWorkers: [helper]`，完整替换用 `replaceWorkers: true` 配合新的 `workers`。临时成员在目标结束且无未决事项后退休。想留下某位成员，任务期间可用 `agora worker add core core/helper`，也可把 `helper: {}` 写入项目的 `workers`。指定长期型号时，在成员配置中写入 `adapter`、`model` 和 `effort`。

本机命令也可以操作同一份预览。将下例的 `ID` 替换成预览返回的 `reorgId`。

```sh
agora reorg preview '{"kind":"split","sources":["core"],"targets":[{"projectId":"core","rootDir":".","focusPaths":["src"]},{"projectId":"docs","rootDir":".","focusPaths":["docs"]}]}'
agora reorg status
agora reorg commit ID
```

需要取消时在切换前执行 `agora reorg cancel ID`。支持的类型为 `split`、`merge`、`rescope`、`relocate`、`reconfigure` 和 `archive`。目标项目使用完整成员模板。只想调整型号或增减成员时请直接使用团队配置。

## 成员中断后的接续

Codex 返回 `cyber_policy` 后，若直接受派的成员已确认停止且没有待核对操作，负责人会自动收到中止通知，继续处理不受影响的工作。其他分支继续运行，已交付结果保留。同批派单仍按批回报。中止通知不算通过。缺少必需证据时，目标仍会显示未完成。

其他引擎中断导致负责人失败时，Agora 保留已交付结果及可恢复目标的共享文件。在终端或网页打开负责人任务，点击「接续原目标」并确认。命令行使用 `agora task resume <负责人任务编号> --run`。取消、执行结果未知和工作副本待核对时不能使用此入口。

接续只唤醒负责人，原失败记录保留。服务商拒绝的请求不会重放或换模型重试。仍须核实未完成的工作和原验收条件，无关交付不能填补缺失结果。

引擎没有启动成功时，任务保持排队并自动重试，间隔从立即逐步延长到 30 秒，原因和次数显示在等待说明里。连续 8 次失败后任务停止，请运行 `agora doctor` 核对引擎，再重新提交。引擎进程意外退出后，同一成员的下一条消息会使用新的进程。

取消后，引擎若在 10 秒内没有停下，Agora 会关闭它的会话，并结束该轮启动的命令。已写入的文件保留，请核对后再继续。

## 知识、工具和技能

可以直接告诉 Chief「在已发布的共享库里查休假规定，告诉我出处和版本」。自己查询时，在网页的「常用命令 → 搜索知识库」里选范围、输入关键词、点开原文。终端用 `/library search 休假`。这两种查询都不启动模型。共享库搜索在扫描限额内优先返回标题或同一行包含所有关键词的卡片，同等匹配时优先返回关键词密度高的正文。最多显示 20 条结果，原文引用仍指向搜索时的发布版本。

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

每台机器首次配置时执行前两行，将 `KB_URL` 设为知识仓库地址。后续可用最后一行手动同步。

```sh
KB_DIR="${AGORA_HOME:-$HOME/.agora}/published"
git clone --no-checkout --single-branch --branch published "$KB_URL" "$KB_DIR"
git -C "$KB_DIR" fetch --prune origin
```

普通查询离线读取本机快照，不会自动刷新。可以让执行写任务的 Chief 在获授权发布后调用 `agora_library(action="sync")`，再搜索核验。同步只从本机已配置的 `origin/published` 快进同名资料库，不改工作目录、不推送。未同步的机器仍能读上次的内容。需交叉核对时，比较两台机器结果中的库名、版本、相对路径和 `contentSha256`。团队的访问与发布权限由知识仓库管理。Remote 只中继查询结果，不托管仓库。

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
- 单个写入者直接使用当前目录。执行纯分析时可选择网页「只读分析」，在 TUI 输入 `/auto --read-only 检查包依赖`，或运行 `agora auto "检查包依赖" --read-only`。只读任务不占目录写锁，也不创建副本。

仅做远端实验或临时构建时，模型用 `repoWrite: false` 申请任务临时目录。它不占仓库写锁，跨轮次和重启保留，交付后清理。显式只读用 `--read-only`，它也限制远端操作。

可以在对话里说「两位成员分别使用各自设备做实验，本地仓库只读，远端操作按原授权执行」。在 TUI 输入 `/auto --no-repo-write 实验要求`，或在网页的常用命令选择「远端实验或临时构建」。CLI 示例为 `agora auto --project main --worker editor --no-repo-write "在授权设备上验证"`。排队时可查看任务卡上的原因。确认任务无需修改本地仓库后，`agora task scratch <taskId>` 可单向收窄未执行任务的权限。指定写入目录或独立副本的任务不适用。

同一目标的成员可以共用工作目录，按文件分工。两人都指定 `scopeDir: "knowledge"` 时，可以同时编辑该目录的不同文件，各自只能写入这个目录。若要改同一文件，先发消息协调。框架不锁单个文件，也不会自动提交共享目录的改动。

当一人写父目录、另一人只写其子目录时，后启动的任务会排队。跨目标、跨工作区的重叠写入也会排队。Chief 在对话中自领协调任务时默认不占写锁。

只有需要独立分支、且允许在副本里创建本地提交时，模型才传 `worktree: true`。也可以在命令行明确申请。

```sh
agora auto "在独立分支验证改动" --project web --worker editor --worktree
```

独立副本要求项目根目录是干净、有提交且位于本地分支的 Git 仓库。不满足时会说明原因并停止该请求。

新副本按锁文件准备依赖，可与无关任务同时进行。模型确认交付后，框架为明确申请的副本保存该任务各轮新增或修改的文件，依次合并并验证。无法提交的改动会保留在副本中，任务详情说明原因。共享工作区不走这一步。

**合并验证**。同一目标内的任务共享同一仓库、分支和合并提交的验证结果。根目录已登记检查时，优先在临时副本运行 `verify`，其次选 `test`。未登记这两项检查时，由一位成员在独立副本验证。检查失败交给一位成员修复，新提交需要重新验证。目标成功后只回收已合并且干净的自动副本。

**处理暂停**。依赖准备失败、切换目标分支、出现本地修改或合并冲突时，先查看任务详情和 `agora worktree list`。保留用户改动，修复原因后使用 `agora task resume <taskId>` 和 `agora auto --wave <waveId>`。冲突需要先明确解决，再合并和验证。Git 钩子或签名拒绝合并提交时，目标分支会还原，任务暂停并附上 Git 给出的原因。不要强制清理尚未交付的分支。

## 手动初始化与日常命令

`agora` 在交互终端打开组织树，自动启动本机 Daemon。默认按当前目录识别工作区，未声明项目时将当前目录登记为 `main`。已有代码目录可以直接接入，无需移动仓库。用 `--workspace team` 指定稳定的工作区名称，后续命令沿用同一名称。

```sh
agora init --workspace team --config ./agora.config.yaml
agora project add docs ~/projects/docs --workspace team
agora auto "先讨论测试策略" --read-only --workspace team
agora auto "请完成前端和接口联调，验收标准是集成测试通过" --workspace team
agora auto "修正文档标题" --project docs --workspace team
agora auto "检查文档" --project docs --create-workers docs/editor,docs/check --workspace team
agora attach --workspace team
```

- 普通对话和任务都使用 `auto`。只读分析可以显式加 `--read-only`。执行中可直接补充要求，也可以用 `@成员` 指定收件人。
- `--create-workers` 在派发前创建明确要求的成员。使用相同 ID 重试不会重复建员。可用 `--command-id <id>` 重放相同的立项请求。
- 工作区的 `defaultPermissionMode` 只接受 `plan` 和 `yolo`。修改后重启空闲服务，配置文件中显式指定的值优先。
- `yolo` 使用引擎的自动模式。引擎仍发出工具请求时，Agora 优先选择「允许一次」。引擎只提供永久授权时不会擅自修改个人设置。只读约束、目录隔离和身份校验独立生效。需要业务判断的问题仍由用户答复，答复后原任务自动继续。
- 关闭 TUI 只会断开客户端。用 `agora workspace list` 查看工作区，`agora status --wave <id>` 查询结果，`agora auto --wave <id>` 继续执行。使用命名工作区时记得加上对应的 `--workspace`。
- 默认数据目录为 `~/.agora`。设置 `AGORA_HOME` 可使用独立的 Daemon、工作区和状态目录。用 `agora daemon stop` 停止空闲服务。重启时从 SQLite 恢复成员、审批、任务、写锁和待重选的模型。

### 长任务和审核

任务不设总轮数或总时长上限。模型配额、人工答复的超时、手动暂停和取消仍会生效。工作区未指定的容量随当前版本默认值，显式设置优先。在工作区 YAML 修改后，重启空闲的本机 Daemon 即可生效。

~~~yaml
runtime:
  concurrency: { interaction: 3, execution: 12 }
  maxResidentProcesses: 16
~~~

交互和执行分别计数。默认最多同时进行 3 轮对话或协调、12 轮任务执行，最多保留 16 个常驻会话。Chief、PM 和 Worker 执行任务或只读评审时共用执行名额。同一成员一次只能执行一轮。等待子任务的成员在当轮结束后释放名额。共用一个 Daemon 的工作区同时受本机总量限制，各项上限默认取所有工作区对应设置的最大值。

希望并行推进多项工作时，可以直接对 Chief 说「把这几项工作放进同一目标，独立的分别派单，谁先完成就先验收。已有调查和同版本验证结果直接复用，公共文件约定一人整合。」按次派单会分批回报。同一次派出的多个成员一起回报。某项任务的执行结果需要核对时，不依赖它的工作照常进行，核对完成后排在它后面的工作自动接上。目标已经停下时，点「继续目标」或运行 `agora auto --wave <waveId>`。

| 需求 | 推荐方式 |
|---|---|
| 一个人就能完成 | 直接交给 Chief，或点名 PM、Worker。 |
| 只审核计划或方案 | 用 `/consult`，由 Chief 直接邀请审阅者。 |
| 一人实现，另一人复核 | 在消息中点名两位成员，说明复核范围。 |
| 只需要审计报告 | 指定只读分析和报告格式。 |

例如，项目中已有 `main/gemini` 和 `main/gpt` 时，可以对 Chief 说下面这段话。

> 请 main/gemini 实现，main/gpt 只读复核。复查聚焦上次阻塞项和新改动，最终版本跑一次完整验证。

在 `yolo` 下，AGY 和 Codex 可自动调用内置 Agora 桥接服务。工具仍受当前角色、任务范围和已登记的脚本约束。只读轮次不授权提交。提交仍需持有该任务的目录写锁。受限环境中的 Unix 套接字测试若报 `listen EPERM`，应记录受限项并在本机复验，不能把它算作通过。发布前可用自开发模式的「升级」在独立目录跑完整测试。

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

任务页优先展示活跃项，每页最多 200 项。点“加载更多任务”可查看更早的记录。网页断线重连后会重新同步状态。写操作按请求 ID 在本机保存回执，重复收到也只执行一次。

发出的消息和操作在本机确认收到前显示「发送中」，并留在当前标签页里。换网络、断线或刷新页面后，10 分钟内的内容自动补发。更早的内容，或本机 `agora` 重新启动过时，会列在输入框上方，由你选择「重发」「编辑」或「删除」。标为「未确认送达」的内容可能已经执行。「重发」不会重复执行，「编辑」后发送的是一条新消息。退出登录会清空这份列表。

1. 在本机项目目录启动 `agora`，点顶栏「Remote」再点「开启分享」。键盘可按两次大写 `R`。每个 TUI 独立选择，初始状态均为关闭。
2. 在 [Agora Remote](https://agora.ddwe.net) 登录。桌面端在顶部选择会话。手机端点左上角切换成员，点右上角打开「工作区概览」，可切换会话、查看完整模型名和思考强度、升级或退出登录。对话、任务、模型、团队预览、消息、历史、答复、审批及工作区命令都由本机执行。
3. 在 TUI 中关闭分享或退出该 TUI，浏览器就不再能访问该会话。已提交的本机任务继续运行。临时断网或换网络后，只要仍处于分享状态，TUI 会在约 20 秒内发现并重连，重连后立即接回原会话。浏览器退出登录会关闭对应的网页连接。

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

### 查看任务与资源

桌面右栏显示当前目标、待答复事项和并行任务。手机或收起右栏后，在输入框上方点「执行中」筛选当前目标的运行任务，点「详情」查看同一目标的全部任务。只有一项问题时，点「等你答复」可直接打开对应问题。青绿表示正在执行，琥珀色提示需要关注的事项，红色标出失败。已补齐的历史中止保留在任务记录中。

网页「任务」按目标分组，可按待处理、进行中、等待中或已结束筛选。点开一项可查看执行人、等待原因、上级与子任务、交付和可用操作。列表里的短摘要来自成员已发出的文字或交付，不额外调用模型。较早记录可在底部加载，筛选计数以已加载任务为准。

「团队」直接显示成员的模型和思考强度。展开「配置详情」查看请求、绑定和引擎确认的型号，点「更换型号」调整配置。在「任务」「团队」「资源」页面，输入框会收起。切回「对话」后，原有草稿和收件人保留。

「资源」显示工作区和本机并发占用、本工作区的资源声明及按型号统计的活动、轮次、累计用时、Token 用量和模型暂停重选次数。型号统计从 v0.21 起累积。引擎未报告的用量显示为 —，配额耗尽次数不能用来推算剩余额度。

成员按需为共享环境、设备或其他稀缺资源约定相同的短别名。例如「两位成员可共享 preview 查看效果，发布前独占 preview，结束即释放」。只有主动声明同一别名的工作才会互相协调。同一 Daemon 下跨工作区生效，无法管理外部程序或其他机器发起的操作。资源名会显示给同事，请勿填写凭据或私有地址。

## 交互与恢复

在支持 SGR 鼠标事件的终端里，`agora` 默认开启鼠标操作。点击左侧成员查看对话，窄窗口可先点「成员」。滚轮在成员列表中切换成员，在右侧浏览内容。点击「最新」回到实时输出。

| 界面操作 | 快捷键 | 行为 |
|---|---|---|
| 点击输入框或「对话」 | Enter 或 i | 发给选中成员，忙时补充当前轮。输入中切换视图保留原收件人 |
| 点击「消息」 | m | 只发送消息，空闲时留到下一轮，不启动任务 |
| 点击「配置」 | t | 让 Chief 预览团队配置，可留空自动分析目录。核对后点击「应用配置」再发送 |
| 点击上方「对话」「任务」「模型」 | 1 / 2 / 3 或 Tab | 切换视图。点击任务查看执行人和验收要求，点击型号按钮选择模型 |
| 滚轮、「历史」「最新」 | ↑ / ↓、PgUp / PgDn、h、End | 切换成员、翻页、加载历史、回到最新 |
| 点击「全文」「收起」 | o | 展开或收起当前任务回执、方案附录 |
| 点击提示或「详情」 | f | 展开待处理事项 |
| 点击审批选项 | a / s / d | 批准一次、会话内批准、拒绝 |
| 点击「回答问题」 | b | 回复当前业务问题 |
| 点击顶栏「Remote」 | R | 打开分享面板，再按 R 切换当前会话的远程访问 |
| 点击「模型」中的「预设」 | p | 编辑引擎和角色的默认型号、思考强度 |
| 点击「命令」 | / | 例如 `/model list`、`/task pause task-123`、`/changes --project web` |
| 点击输入文字、「发送」「取消」 | ← / →、Enter、Esc | 定位光标、发送、放弃编辑。Alt+Enter 换行，Ctrl+U 清空输入 |
| 点击顶栏「帮助」「退出」 | ?、q | 查看快捷键、退出界面。后台任务继续运行 |

在任务详情中点击「暂停任务」或「恢复任务」，或在终端模型视图中选择备用模型，都会先填入对应命令。确认内容后点击「发送」执行，按 Esc 可取消。

要用终端原生方式选取和复制文字，在浏览状态按 `v` 关闭鼠标接管，再按一次恢复。也可用 `agora --no-mouse` 启动纯键盘模式。建议终端至少 80 列 × 24 行，最小 40 列 × 13 行。

粘贴多行文字会保留换行和缩进，输入框里用 `↵` 表示。最近的回复可以向上滚动从头阅读，超过约 2000 行的部分和更早的内容按 `h` 加载。重新打开终端时先显示最近的回复，按 `h` 补上其间的提问。

后台服务停止或重启时，终端会提示连接已断开，恢复后自动补上期间的内容。此时发送消息会重新启动后台。没有发出的内容放回输入框。

普通消息会尝试直接补充到收件人当前的执行轮次（Steer）。「已送达」表示引擎接收了指令，任务进度看随后答复。若本轮明确未接收，消息留到下一轮。投递状态未知时不会自动重发。等待审批时仍可补充背景，发送消息不会代替批准、拒绝、模型选择或问题答复。多个问题可用 `agora answer <inputId> '{"questionId":["answer"]}'` 一起答复。

| 退出码 | 处理方式 |
|---|---|
| 0 | 已交付，可查看交付物及版本 |
| 1 | 失败或无法继续，查看 `reason`。未派单的目标会报告 `no_tasks` |
| 2 | 需要输入、重选模型、处理暂停或核对执行结果 |
| 3 | 必选任务完成，部分可选任务未完成 |
| 130 | 用户取消 |

「本轮结束」后的执行回执默认收起。网页点击「执行详情」，终端点击对应回执或按 `o` 查看编号、错误和交付明细，再次操作即可收起。正文、审批和问题保持可见。

终端任务页和网页任务栏的「目标概览」显示本次目标的交付数、活跃成员、等待数、用时和最近活动。点击标题打开负责人任务。计数随派单和复审调整，已交付的报告仍可能含有未通过或未验证项。

任务列表显示正在等谁、排队原因、当前操作和上次活动时间。工具并行运行时，进度栏同时显示刚结束的操作结果和仍在进行的工作。例如「版本管理 · 权限受限 · 远端运行测试中」表示版本管理操作遇到权限问题，远端测试仍在继续。长命令可能暂时没有输出。工具参数、原始输出和思考正文不会出现在进度栏。用量按引擎分别显示新增输入、缓存输入、输出、推理和执行时长，缺失值显示为 —。

「已交付」表示负责人明确确认交付。存在未通过、未验证或搁置项时，模型可同时标注多个例外。「已验证」还要求登记的检查与交付版本匹配。远端实测由模型报告，不能自动代替本机检查。报告中有明确未通过项时，自动升级不会发布该目标的改动。漏写确认行时系统只提醒一次，用户无须输入特殊格式。

中止记录会保留。目标按明确关联的补交和复审结果结算。若其他成员已独立交付同一职责，Chief 可核对报告并关联。目标结束后，也可手动核对并补录依据。

```sh
agora task report <已交付任务ID>
agora task link <中止任务ID> <已交付任务ID> --message "写明覆盖了哪些原验收项和验证依据"
agora status --wave <目标ID> --json
```

`link` 和 `status --wave` 只依据现有记录重算，不派单，不调用模型。`interruptions.unresolved` 列出尚未补齐的中止任务，`exceptions` 列出仍含检查或验收例外的报告。无明确关联的旧意见仍可查阅。不要用无关任务或未核实的报告补交。

如果历史任务误显示成功，且必需的后台结果在负责人结束后才返回，可先执行 `agora task resume <负责人任务ID>`，再执行 `agora auto --wave <waveId>`。它只接续未收取且仍有效的回报，不重复执行已经完成的协作者任务。

任务已结束但没有交付物时，查看文件变化和审批结果，再决定是否执行 `agora task retry <taskId>`，随后执行 `agora auto --wave <waveId>`。停机结果未知时使用 `agora reconcile` 核对，不能用普通重试代替。可用 `task pause|resume|cancel` 操作任务，或 `cancel <waveId>` 取消整个目标。

某个工作区的数据文件损坏或无法打开时，其他工作区照常使用。`agora doctor` 和 `agora workspace list` 会列出它的名称、原因和文件位置。还原数据文件后，在原项目目录重新运行 `agora` 即可打开，无需重启 Daemon。

## 本地交付

```sh
agora changes --project web
agora commit src/app.ts src/app.test.ts --message "Update form validation" --project web
agora worktree list --project web
```

独立副本只在本地保存并合并。普通共享目录的提交只处理明确列出的文件。推送远端、创建 PR、覆盖或丢弃用户改动仍需用户明确授权。

工作区、任务调度和交付流程见 [系统架构](docs/ARCHITECTURE.md)。

## 用 Agora 开发 Agora

用已安装的 Agora 管理源码目录。先在 AgentAgora 仓库根目录运行 `agora help`，检查第一组命令中是否有 `--self-dev`。如果还没安装，请先按[启动](#启动)一节构建并解压本机发布包，把解压目录下的 `bin` 加入 `PATH`。

### 首次启动与再次进入

第一次创建开发分支时运行 `git switch -c dev/agora`。如果分支已经存在，运行 `git switch dev/agora`。当前已在该分支时可以跳过这一步。

在仓库根目录运行以下命令。第一次和以后启动都用同一条命令。

```sh
agora --self-dev
```

首次启动会自动创建 `agora.dev.yaml`，该文件已被 Git 忽略，无需预先创建或传入 `--config`。再次启动会复用已有配置。顶栏应显示 `agora-dev`。首次空工作区只有 Chief。已有工作区沿用原团队。

如果有多个源码副本，为每个副本取不同的工作区名，例如 `agora --self-dev --workspace agora-lab`。后续进入该副本时沿用同一个名称。

首次进入工作区会自动登记本仓库的本机检查脚本。可以在另一个本机终端查看清单。

```sh
agora --workspace agora-dev checks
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

默认关闭。在升级面板点「开启」并确认，或在自开发 TUI 输入 `/upgrade auto on`。这会授权当前工作区后续符合条件的任务自动提交并推送到指定的 GitHub 分支，随后部署远端并更新本机。设置跨重启保留，仓库、工作区或部署目标变化后需要重新开启。用 `/upgrade auto off` 关闭。仅想用一次时，在网页发送消息前勾选「交付成功后升级」。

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

只为可信源码和可信操作人开启自开发分享。完整升级会发布当前分支中尚未推送的提交，以及工作区中未忽略的源码改动。构建前先检查新增历史、待发布文件和常见私密内容，指出文件和行号，推送前再查一次，并拒绝覆盖已有暂存、远端分叉和强制推送。扫描能识别常见服务的密钥格式、写在代码或配置里的密码和令牌、私钥、JWT 和本机路径，但无法识别所有敏感信息，请将私人文件放在仓库外。普通分享没有升级权限，网页不能指定服务器、仓库、分支或发布包路径。

#### 验证与恢复

升级进程在临时源码副本运行类型检查、单元测试、回归测试和远端联调测试。远端先构建候选镜像并测试启动。完整升级推送成功后，若本机构建有变化，后台会等待各工作区的当前轮次结束，备份数据库并验证本机候选版本。切换容器后会从公网核对版本和网页文件，再激活本机版本。相同的本机构建会跳过重启。切换自检失败会尝试恢复原服务，已经推送到 GitHub 的提交会保留。

原本开启的分享会随本机受控重启恢复。网页版本变化时，浏览器自动刷新，尝试接回原会话、成员和草稿。尚未送达的操作在接回后自动补发，已送达的不会重复执行。登录有效期为 8 小时，账号或配对设置改变后需要重新登录。主动关闭分享后不会自行开启。待审批、待重选和执行结果未知的任务保留处理入口。原生模型上下文能否续接取决于引擎。电脑关机时任务无法转到服务器执行。

```sh
agora --version
agora upgrade status
agora upgrade status --json
```

详细日志在 `$AGORA_HOME/upgrade.log`。升级进程异常中断时，重新运行 `agora upgrade` 先恢复未完成的事务。恢复之前不会启动后台服务，以免新内容被旧备份覆盖。也可用 `agora upgrade --package <本机发布包.tar.gz>` 安装自行验证的可信发布包，该方式跳过源码构建和测试。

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
