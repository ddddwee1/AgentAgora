# AgentAgora

AgentAgora 是运行在 Mac 和 Linux 上的多智能体开发工具。它把 **Codex、Gemini（AGY）和 Claude Code** 接到同一个工作区，让不同模型分工实现、测试和评审代码改动。只装一种引擎也能用。

你可以在终端发起任务，离开电脑后用手机回答问题，再回到本机核对代码、测试和评审记录。本机守护进程负责调度和保存工作区状态。模型调用通过各自的 CLI 进行，网页控制和共享知识服务都可按需启用。

[快速启动](#启动) · [跑第一个任务](#从一个目标开始) · [使用手册](docs/GUIDE.md) · [系统架构](docs/ARCHITECTURE.md) · [开发与升级](docs/DEVELOPMENT.md)

## 当前状态

**0.48.1** 让 Chief 按返回顺序安排后续工作。

- `wait` 采用 `any`。任一任务有结果就唤醒一次，其余任务继续运行。模型根据剩余清单决定是否再等。
- Chief 可以通过 `agora_task` 批量暂停和恢复任务。旧执行核实停止后，先让 Chief 判断是否接续。
- Linux 容器中，进程组只剩僵尸进程时可以完成停止核验。

**0.48.0** 引入了以下协作能力。

- 是否接手移交、是否从等待中继续、等作业时是否收尾，都在成员自己的会话里带着工具决定。
- `wait` 可以等本目标里的任何任务。
- 接续不再限于自己派出的、同一成员和同一模型。
- 报告完整保存到 128 KiB，分页读取。
- 引擎配额耗尽或型号不可用时，成员改用备用引擎继续。
- 只用工具没说话但改了文件的轮次，存为待复核交付。

[协作与移交](docs/GUIDE.md#运行中协调与移交) · [交付与验收](docs/GUIDE.md#交付与验收) · [切换引擎](docs/GUIDE.md#切换正在使用的引擎)

**只有声明为归档界限的版本才会归档旧会话。** 当前界限是 0.46.0。从 0.46.0、0.47.0 或 0.48.0 升级到 0.48.1 会接续成员、对话、任务和模型绑定；从更早的版本升级会归档一次，并在原工作区新开会话。项目文件、Git 改动和独立知识库始终保留。[查看归档与恢复规则](docs/GUIDE.md#会话版本与自动归档)

按 `4` 打开终端的「额度」，或在网页「资源」页查看[当前账号的剩余额度和重置时间](docs/GUIDE.md#查看账号额度)。也可运行 `agora quota`。各 CLI 独立查询，缺少额度接口仍能正常启动。

目标结束后，Chief 会在空闲时从有验证依据的报告中[整理项目知识](docs/KNOWLEDGE.md#目标结束后的自动整理)，默认只存本机稿。打开执行面板的「知识沉淀」查看结果，或问 Chief “最近三个目标留下了哪些结论，依据是什么？”

还可以直接问 Chief “还有哪些知识没推送，哪些请求等我确认？” Chief 从本机读取[知识库摘要](docs/KNOWLEDGE.md#由-chief-盘点稿件)，不发送请求，也不能代替你确认。

支持[在 Linux 上使用](docs/GUIDE.md#在-linux-上使用)，包括 WSL2。0.47 起不再需要 `bubblewrap`，也没有其他系统依赖。

支持[跨目标接续](docs/GUIDE.md#跨目标接续)。Chief 可以查阅自己直接委派的历史报告，并按原成员和模型接续指定交付。终端和网页会说明报告不可读、模型不匹配和资源占用等原因。

- **命令** 直接运行 `agora help` 查看命令。Chief 用内置的 `agora_task` 查询阻塞、核验中断和重新调度任务。
- **团队** 每个工作区都有一位 Chief 和一份成员名单。Worker 可以直接联系同事、分工和复验。
- **知识** 成员把值得复用的结论直接写进[知识库](docs/GUIDE.md#知识库)，不再有候选和逐条批准。开发偏好改为写进仓库的 `AGENTS.md`。历史版本、合并、举报和管理在知识服务的网页上操作。

用 `agora --version` 查看安装包版本，`agora upgrade status` 查看本机升级进度，`git rev-parse --short HEAD` 查看源码提交。独立知识服务有自己的[部署流程](docs/KNOWLEDGE.md#服务部署)。

## 启动

支持 **macOS** 和 **Linux**（包括 WSL2）。请准备 Git 和 Node.js（建议 22.22 或更高版本），并至少安装和登录一种本机 CLI（`codex`、`agy` 或 `claude`）。从源码构建时使用仓库指定的 `pnpm@12.21.0`。

### 从源码安装

在希望存放源码的目录中执行。已有源码时，直接从仓库根目录的 `pnpm install` 开始。

```sh
git clone https://github.com/ddddwee1/AgentAgora.git
cd AgentAgora
pnpm install --frozen-lockfile
pnpm release:local

pkg=$(node -p '["agent-agora", require("./package.json").version, process.platform, process.arch].join("-")')
mkdir -p "$HOME/.local/opt"
tar -xzf "dist/$pkg.tar.gz" -C "$HOME/.local/opt"
export PATH="$HOME/.local/opt/$pkg/bin:$PATH"
```

已有本机发布包时，解压对应平台的 `agent-agora-*.tar.gz`，把解压目录下的 `bin` 加入 `PATH` 即可。上面的 `export` 只影响当前终端。若要在新终端使用，请把解压后的实际 `bin` 路径加入 shell 启动配置。

### 打开已有项目

> **先确认信任范围。** 成员的命令以你的账号权限直接运行，没有沙箱，可以读写项目以外的文件，包括 SSH 密钥和其他项目。请只在信任的项目中使用。详见[成员权限](docs/GUIDE.md#工作区与工具权限)。

将目录换成你自己的项目根目录。

```sh
cd ~/projects/my-app
agora doctor
agora
```

`doctor` 检查本机平台、系统依赖和引擎。`agora` 把当前目录登记为工作区并打开终端界面，首次打开只有 Chief。下次在同一目录运行 `agora` 即可接回。

其余操作见 `agora help`，共 18 个命令。在终端界面里把 `agora` 换成 `/` 就能执行同一个命令，例如 `/status`。

## 从一个目标开始

在终端界面按 Enter，向 Chief 描述任务、验收标准和授权范围。在包含前端和接口服务的项目里，可以这样说。

> 修复订单列表偶尔重复加载的问题。先复现，让一人修复、另一人独立复核。保留我已有的改动，不提交、不推送。最后给出复现步骤、改动文件、测试结果和未验证项。

Chief 按需创建成员并派单，目标结束后仍可联系原成员。也可以在另一个终端从项目根目录直接运行。下面每条命令都可以单独使用。

```sh
agora auto "梳理订单请求路径，列出可能重复发起请求的位置，先不修改文件"
agora auto "为订单翻页补回归测试，运行后报告失败用例"
agora status
```

一个目标（Wave）可以拆成多个任务。目标编号以 `wave-` 开头，用来查看整体结果。任务编号以 `task-` 开头，用来核对某一份交付。

| 你想做的事 | 操作 |
| --- | --- |
| 先讨论，再决定是否动手 | 直接发给 Chief，写明先不改文件。小改动可以让它当场完成，较大的工作会派单。 |
| 指定执行人或型号 | 在消息里写明，例如「请一位 Claude 成员复核」。Chief 创建对应的成员。 |
| 执行中补充要求 | 选中正在执行的成员继续输入，或用 `@成员` 指定收件人，消息会补充到它当前的一轮。 |
| 直接找某位成员 | 用 `@成员` 开头。空闲的成员在自己的会话里答复，可以查代码、跑命令，需要改仓库时自己接手任务。 |
| 看进度或排队原因 | 打开「任务」查看当前操作、并行数量、最近输出、资源等待和待答复事项。 |
| 核对结果 | 在任务详情查看交付，或运行 `agora status <任务编号>`。用 `agora status <目标编号>` 根据已有证据复核整个目标。 |
| 暂停、继续或取消 | 运行 `agora pause`、`agora resume` 或 `agora cancel`，后面跟目标或任务编号。也可以请 Chief 批量暂停或恢复指定任务。整个目标的恢复仍由你操作。 |

**已交付和已验证要分开看。** 成员可以交付一份指出测试失败的报告。验收时请核对报告中的版本、测试结果和未验证项。成员没提交报告时，它最后的答复标为「未提交报告 · 待复核」。目标结果看根任务的交付，子任务的失败和例外照常列出。

开发约定写进仓库的 `AGENTS.md`，Claude Code 成员读取的是 `CLAUDE.md`。

## 团队与模型

Chief 负责协调和汇报。用户、Chief 和工作中的 Worker 都可以邀请同事。工作结束后成员仍在，模型进程可以休眠。下一次用 `@成员` 联系，或向 Chief 说明需要谁接手。

| 常见问题 | 当前行为 |
| --- | --- |
| 支持哪些模型？ | `agora model catalog` 查询本机引擎提供的型号与推理强度。`agora model` 显示成员的绑定与各引擎的预设。 |
| 怎么设定默认型号？ | 在终端按 `p` 或在网页「引擎预设」修改各引擎的预设，也可以用 `agora model set codex <型号>`。单个成员用 `agora model set <成员> <引擎> <型号>`。 |
| 运行中换模型会怎样？ | 当前轮次先结束，新绑定从下一轮起生效。跨 CLI 时，Agora 用任务、下一步和已保存的交付重建上下文。旧 CLI 的完整聊天及工具输出不会自动迁移。 |
| 如何保留交接材料？ | 请成员把方案、关键结论和未完成项保存到项目的 `.agora/artifacts/`，后续成员用 `agora_board` 按文件名读取。 |
| 多人能否同时工作？ | 默认每个工作区有 3 个交互名额、12 个执行名额、16 个常驻进程名额。Chief 执行任务也计入负载。同一成员一次执行一轮。 |
| 如何避免互相覆盖？ | 目录重叠时允许并行，成员按文件分工，修改同一文件前先协调。需要独立分支时自己建 Git worktree，作为新工作区打开。仅做远端实验可选 `--no-repo-write`，成员在独立临时目录工作，不改本机项目。 |

[模型与预设](docs/GUIDE.md#工作区和模型) · [请求协作](docs/GUIDE.md#让成员直接协作) · [并行写入](docs/GUIDE.md#并行写入与临时目录) · [本地交付与 Git 保护](docs/GUIDE.md#本地交付)

## 中断后继续

任务和会话状态由本机 Daemon 管理，默认数据目录为 `~/.agora`。关闭终端界面会断开客户端，后台任务仍可继续。使用 `AGORA_HOME` 或 `--workspace` 时，后续命令沿用相同设置。

| 看到的状态 | 下一步 |
| --- | --- |
| 等待用户答复 | 在终端或网页回答，或运行 `agora answer <问题ID> "答复"`。 |
| 模型配额用尽或型号不可用 | 用 `agora model set` 选择可用型号，再按回执提示运行 `agora resume <目标编号>`。 |
| 有后台作业 | 本机运行 `agora jobs` 查看作业编号、退出依据、设备观测与归档前的待核对项。 |
| 核验停止中 | Daemon 自动核验原会话和作业，核实停止后由 Chief 决定是否接续。缺少停止依据时，请先核对外部作业和本机进程，再使用[人工确认入口](docs/GUIDE.md#确认中断的执行已停止)。 |

取消任务会终止它。需要稍后继续时优先使用暂停。Codex 因 `cyber_policy` 中止时，成员默认改用 Gemini 继续原任务，此后一直使用，直到你为它另选型号。备用引擎可以[更换或关闭](docs/GUIDE.md#切换正在使用的引擎)。[中断处理与恢复条件](docs/GUIDE.md#成员中断后的接续)

## Remote 网页控制

本机可以独立运行。需要从手机或另一台电脑接续时，先在 [Agora Remote](https://agora.ddwe.net) 或自建站点登录。

1. 在本机运行 `agora remote pair`，到网页「我的设备」输入配对码，核对设备和账号后在两端确认。
2. 在项目目录运行 `agora`，按大写 `R` 打开 Remote 面板，开启当前工作区分享。
3. 在浏览器选择该会话，查看任务与实时负载、补充指令、回答问题或暂停目标。保持发起分享的终端界面在线。

Remote 中继会处理已分享会话的消息。只使用可信站点。关闭分享或退出该终端界面后，网页连接随之断开，本机 Daemon 仍可继续运行任务。

外部 Agent 可以通过 [MCP 或 REST API](docs/REMOTE-AGENTS.md) 访问指定分享。在多用户网页选中会话，打开「设置 → 外部 Agent」创建短期令牌。默认只读，允许发送消息需要单独确认。

[网页操作与配对](docs/GUIDE.md#remote-网页控制) · [站点部署和多用户管理](docs/REMOTE-MULTIUSER.md)

## 知识库

未连接共享服务时，`agora kb` 默认使用本机个人库。接入服务后，草稿先保存在本机，推送后才会共享。工作区与知识服务分别授权。

```sh
agora kb                          # 知识来源、草稿和未决请求
agora kb search "订单翻页"
agora kb search --scope local     # 不带关键词就列出全部
```

成员在任务中可以直接把值得复用的结论写进知识库，先存为本机稿，推送后才会共享。代码或环境变化后，旧结论仍需重新验证。知识服务的客户端、服务端和独立网页都在本仓库中，实际知识数据保存在运行环境。

站点[开放访客浏览](docs/KNOWLEDGE.md#开放访客浏览)后，任何人都可以从知识库首页点击「免凭证只读浏览」，或直接访问站点的 `/read`，搜索和阅读当前共享正文及附注。编辑、反馈和查看历史版本仍需个人凭证。

[默认知识库](docs/KNOWLEDGE.md#默认知识库) · [编辑、同步与分享](docs/KNOWLEDGE.md#记录与推送) · [独立知识网页](docs/KNOWLEDGE.md#在网页查阅与维护)

## 在原目录重新开始

先运行 `agora workspace reset --dry-run`，查看目标、阻塞项和备份估算。网页入口在「设置 → 重置工作区」。**网页默认只清历史，CLI 不带选项时会同时重置成员和模型设置。**

| 希望保留什么 | 命令 |
| --- | --- |
| 保留成员和模型选择，只清历史 | `agora workspace reset --keep-config` |
| 保留代码与知识，只留 Chief，模型恢复默认 | `agora workspace reset` |

两种模式都会先归档，保留工作树、未提交改动和原授权范围内的知识。用 `agora workspace` 查看备份，用 `agora workspace restore <备份ID> --dry-run` 预览恢复。[重置和恢复细节](docs/GUIDE.md#在原目录重新开始)

## 源码导览

终端通过本机 Daemon 提交任务。Daemon 根据依赖、设备和可用名额调度成员，再由适配器启动对应的 CLI。模型使用 MCP 工具协作，每次调用都要核对当前成员和任务的权限。

| 想了解的行为 | 源码入口 |
| --- | --- |
| 终端命令、交互界面和后台连接 | `packages/cli/`、`packages/daemon/` |
| 分工、调度、写入范围、Git 操作和 SQLite 状态 | `packages/core/src/` |
| 启动引擎、恢复会话、答复引擎申请与工具回执 | `packages/adapters/src/` |
| 角色工具目录、调用权限和消息格式 | `packages/mcp-server/`、`packages/protocol/` |
| 网页控制、设备配对与消息中继 | `remote/` |
| 知识库的稿件、同步与版本 | `packages/core/src/exchange/`、`packages/core/src/knowledge/` |
| 独立知识网页和服务构建 | `packages/cli/knowledge-ui/`、`scripts/knowledge/` |

## 用 Agora 开发 Agora

用已安装的稳定版在源码目录运行 `agora --self-dev`。开发工作区默认使用单独的 `agora.dev.yaml`。改动后可在源码根目录运行以下检查。

```sh
pnpm install --frozen-lockfile
npm --prefix remote ci --ignore-scripts
pnpm verify
```

`pnpm verify` 检查类型、构建并运行全部测试，不启动真实模型。改动期间用 `pnpm test <文件或目录>` 只跑相关测试。`pnpm release:local` 只生成本机安装包。**`agora upgrade full` 会提交并推送代码、升级本机并部署 Remote**，需要先登记部署目标。

[开发与升级手册](docs/DEVELOPMENT.md) · [系统架构与源码分工](docs/ARCHITECTURE.md#运行结构) · [本机存储与恢复](docs/ARCHITECTURE.md#持久化与恢复) · [独立知识服务部署](docs/KNOWLEDGE.md#服务部署)
