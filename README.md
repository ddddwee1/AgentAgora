# AgentAgora

AgentAgora 是运行在 Mac 上的多智能体开发工具。它把 **Codex、Gemini（AGY）和 Claude Code** 接到同一个工作区，让不同模型分工实现、测试和评审跨仓库的改动。只装一种引擎也能用。

你可以在终端发起任务，离开电脑后用手机回答问题，再回到本机核对代码、测试和评审记录。本机守护进程负责调度和保存工作区状态。模型调用通过各自的 CLI 进行，网页控制和共享知识服务都可按需启用。

[快速启动](#启动) · [跑第一个任务](#从一个目标开始) · [使用手册](docs/GUIDE.md) · [系统架构](docs/ARCHITECTURE.md) · [开发与升级](docs/DEVELOPMENT.md)

## 当前状态

截至 **2026-12-28**，源码和最近部署的版本号都是 `0.32.1`。判断 Claude Code 的沙箱行为时，需要同时看提交号。

| 代码状态 | 已包含的变化 |
| --- | --- |
| 已部署到本机和 Remote · [`c6f37e4`](https://github.com/ddddwee1/AgentAgora/commit/c6f37e4382f35c9c05b6ba63a6deed898fc1a075) | 三种引擎使用各自的原生沙箱。任务页显示并行工具、耗时、上次输出时间和可用的退出码。只读评审有独立临时目录，复审可单独关闭本地缺陷，获授权的成员可按文件提交之前轮次的改动。 |
| `main` 新增的 [`4686d88`](https://github.com/ddddwee1/AgentAgora/commit/4686d88af8ef17c49d7a3763500a2bbfcacfa23c) | Claude Code 可以逐次申请在沙箱外运行 SSH 等命令。即使管道末端的 `head` 返回成功，Agora 也能识别典型的 SSH 连接错误。**这项改动已推送，尚未部署到上述环境。** |

**验证记录**　`4686d88` 在 macOS arm64、Node.js 22.22.2 上通过 `pnpm verify`。单元测试 978 项通过、5 项跳过，回归测试 179 项通过，Remote 联调 68 项通过。真实模型在线探测另行运行。

用 `agora --version` 查看安装包版本，`agora upgrade status` 查看本机升级进度，`git rev-parse --short HEAD` 查看源码提交。独立知识服务有自己的[部署流程](docs/KNOWLEDGE.md#服务部署)。

## 启动

成员的原生沙箱目前只支持 **macOS**。请准备 Git 和 Node.js（建议 22.22 或更高版本），并至少安装和登录一种本机 CLI（`codex`、`agy` 或 `claude`）。从源码构建时使用仓库指定的 `pnpm@12.21.0`。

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

> **先确认信任范围。** 默认为 `yolo`，引擎明确列出命令时，Agora 会自动批准沙箱外执行请求，包括只读任务中的此类请求。获准的命令拥有本机账号权限。需要逐次审核时，请在首次启动前将项目 `agora.config.yaml` 中的 `runtime.defaultPermissionMode` 设为 `plan`。详见[权限与沙箱](docs/GUIDE.md#工作区与工具权限)。

将目录换成你自己的项目根目录。

```sh
cd ~/projects/my-app
agora doctor
agora init
agora
```

`doctor` 检查本机平台和引擎。`init` 显示工作区 ID、根目录和项目列表。没有团队配置时，首次打开会得到一个 Chief 和一个名为 `main` 的项目。下次在同一目录运行 `agora` 即可接回工作区。

## 从一个目标开始

在终端界面按 Enter，向 Chief 描述任务、验收标准和授权范围。在包含前端和接口服务的工作区里，可以这样说。

> 修复订单列表偶尔重复加载的问题。先复现，让一人修复、另一人独立复核。保留我已有的改动，不提交、不推送。最后给出复现步骤、改动文件、测试结果和未验证项。

也可以在另一个终端从项目根目录直接运行。下面每条命令都可以单独使用。

```sh
agora auto "只读梳理订单请求路径，列出可能重复发起请求的位置" --read-only
agora auto "为订单翻页补回归测试，运行后报告失败用例" --chief
agora checks
agora status
```

一个目标（Wave）可以拆成多个任务。目标 ID 用来查看整体结果，任务 ID 用来核对某一份交付。

| 你想做的事 | 操作 |
| --- | --- |
| 先讨论，再决定是否动手 | 直接发给 Chief。普通对话先只读处理，需要写入时再派单。 |
| 让指定成员处理 | 在对话中输入 `@项目/成员`，或用 `agora auto "任务" --project web --worker editor`。 |
| 执行中补充要求 | 在当前成员对话里继续输入。只留言、不启动新任务可用 `agora message chief "补充说明"`。 |
| 看进度或排队原因 | 打开「任务」查看当前操作、并行数量、最近输出、资源等待和待答复事项。 |
| 核对结果 | 在任务详情查看交付，或运行 `agora task report <任务ID>`。用 `agora status --wave <目标ID>` 根据已有证据复核整个目标。 |

**已交付和已验证要分开看。** 成员可以交付一份指出测试失败的报告。验收时请核对报告中的版本、检查结果和未验证项。复审可以确认本地缺陷已关闭，同时保留真机或其他环境的待验项。

## 团队与模型

一个工作区可以包含多个项目。**Chief** 负责目标、分工和最终汇总，**PM** 可选，负责单个项目，**Worker** 执行开发、测试或评审。Chief 可以亲自执行，也可以直派 Worker。等待协作结果的成员会在本轮结束后释放执行名额，结果到齐后由 Agora 接续。

想固定一支团队时，先让 Chief 生成配置预览。以下示例假设工作区里已有 `frontend/` 和 `backend/`。

```sh
agora setup "前端项目 web 使用 frontend，后端项目 api 使用 backend，各设一位 PM 和一名叫 editor 的 Worker" --dry-run
```

核对 YAML 中的项目根目录、角色和引擎后，运行 `agora setup --apply` 应用最近一次预览。省略 `--dry-run` 会直接写入并应用。

| 常见问题 | 当前行为 |
| --- | --- |
| 支持哪些模型？ | `agora model catalog` 查询本机引擎提供的型号与推理强度。`agora model list` 显示成员的选择、绑定与待生效状态。 |
| 运行中换模型会怎样？ | 当前轮次先结束，新绑定从下一轮起生效。跨 CLI 时，Agora 用任务、下一步和已保存的交付重建上下文。旧 CLI 的完整聊天及工具输出不会自动迁移。 |
| 如何保留交接材料？ | 请成员把方案、关键结论和未完成项保存到项目的 `.agora/artifacts/`，后续成员可通过共享看板读取。 |
| 多人能否同时工作？ | 默认每个工作区有 3 个交互名额、12 个执行名额、16 个常驻进程名额。Chief 执行任务也计入负载。同一成员一次执行一轮。 |
| 如何避免互相覆盖？ | 共享目录按文件分工。需要隔离时，可给 PM 或 Worker 指定 `--worktree`。仅做远端实验可选 `--no-repo-write`，本机项目只读，临时目录可写。 |

[团队配置示例](docs/GUIDE.md#请-chief-配置工作区) · [切换模型](docs/GUIDE.md#工作区和模型) · [并行开发](docs/GUIDE.md#一个仓库多个-pm) · [本地交付与 Git 保护](docs/GUIDE.md#本地交付)

## 中断后继续

任务和会话状态由本机 Daemon 管理，默认数据目录为 `~/.agora`。关闭终端界面会断开客户端，后台任务仍可继续。使用 `AGORA_HOME` 或 `--workspace` 时，后续命令沿用相同设置。

| 看到的状态 | 下一步 |
| --- | --- |
| 等待用户答复 | 在终端或网页回答，或运行 `agora answer <问题ID> "答复"`。 |
| 等待审批 | 核对命令、目录和权限范围，再选择允许或拒绝。 |
| 模型配额用尽或型号不可用 | 显式选择可用型号，按回执提示用 `agora auto --wave <目标ID>` 续跑。 |
| 负责人显示「接续原目标」 | 运行 `agora task resume <负责人任务ID> --run`，保留其他成员已交付的结果。 |
| 执行结果未知 | 先核对进程、Git 状态和远端副作用，再按提示处理 `agora reconcile`。避免直接重复执行。 |

取消任务会终止它。需要稍后继续时优先使用暂停。模型提供方拒绝的请求不会因换模型而自动重放。[中断处理与恢复条件](docs/GUIDE.md#成员中断后的接续)

## Remote 网页控制

本机可以独立运行。需要从手机或另一台电脑接续时，先在 [Agora Remote](https://agora.ddwe.net) 或自建站点登录。

1. 在本机运行 `agora remote pair`，到网页「我的设备」输入配对码，核对设备和账号后在两端确认。
2. 在项目目录运行 `agora`，按大写 `R` 打开 Remote 面板，开启当前工作区分享。
3. 在浏览器选择该会话，查看任务与实时负载、补充指令、回答问题或审批。保持发起分享的终端界面在线。

Remote 中继会处理已分享会话的消息。只使用可信站点。关闭分享或退出该终端界面后，网页连接随之断开，本机 Daemon 仍可继续运行任务。

[网页操作与配对](docs/GUIDE.md#remote-网页控制) · [站点部署和多用户管理](docs/REMOTE-MULTIUSER.md)

## 知识库

未连接共享服务时，`agora kb` 默认使用本机个人库。接入服务后，草稿先保存在本机，推送后才会共享。工作区团队与知识服务分别授权。

```sh
agora kb status
agora kb search "订单翻页"
```

项目可以单独启用交付候选采集。知识证据记录某一版知识引用了哪份任务报告。查阅旧报告可以帮助复现，当前版本仍需重新验证。知识服务的客户端、服务端和独立网页都在本仓库中，实际知识数据保存在运行环境。

[默认知识库](docs/KNOWLEDGE.md#默认知识库) · [编辑、同步与分享](docs/KNOWLEDGE.md#记录与推送) · [独立知识网页](docs/KNOWLEDGE.md#在网页查阅与维护)

## 在原目录重新开始

先运行 `agora workspace reset --dry-run`，查看目标、阻塞项、知识绑定和备份估算。网页入口在「设置 → 重置工作区」。**网页默认只清历史，CLI 不带选项时会同时重置团队。**

| 希望保留什么 | CLI | TUI |
| --- | --- | --- |
| 保留项目、常驻成员和模型选择，只清历史 | `agora workspace reset --keep-config` | `/reset history` |
| 保留代码与知识，重新建立 Chief 和空的 `main` 项目 | `agora workspace reset` | `/reset all` |

两种模式都会先归档，保留工作树、未提交改动和原授权范围内的知识。用 `agora workspace backups` 查看备份，用 `agora workspace restore <备份ID> --dry-run` 预览恢复。[重置和恢复细节](docs/GUIDE.md#在原目录重新开始)

## 源码导览

终端通过本机 Daemon 提交任务。Daemon 根据角色、依赖和可用名额调度成员，再由适配器启动对应的 CLI。模型使用 MCP 工具协作，每次调用都要核对当前成员和任务的权限。

| 想了解的行为 | 源码入口 |
| --- | --- |
| 终端命令、交互界面和后台连接 | `packages/cli/`、`packages/daemon/` |
| 分工、调度、检查、Git 操作和 SQLite 状态 | `packages/core/src/` |
| 启动引擎、恢复会话、处理审批与工具回执 | `packages/adapters/src/` |
| 角色工具目录、调用权限和消息格式 | `packages/mcp-server/`、`packages/protocol/` |
| 网页控制、设备配对与消息中继 | `remote/` |
| 知识同步与版本、项目候选和证据 | `packages/core/src/exchange/`、`packages/core/src/knowledge/` |
| 独立知识网页和服务构建 | `packages/cli/knowledge-ui/`、`scripts/knowledge/` |

## 用 Agora 开发 Agora

用已安装的稳定版在源码目录运行 `agora --self-dev`。开发工作区默认使用单独的 `agora.dev.yaml`。改动后可在源码根目录运行以下检查。

```sh
pnpm install --frozen-lockfile
npm --prefix remote ci --ignore-scripts
pnpm verify
```

`pnpm verify` 包括类型检查、构建、离线单元测试、回归测试和 Remote 联调。真实模型探测单独启用。`pnpm release:local` 只生成本机安装包。**`agora upgrade --full` 会提交并推送代码、升级本机并部署 Remote**，需要先登记部署目标。

[开发与升级手册](docs/DEVELOPMENT.md) · [系统架构与源码分工](docs/ARCHITECTURE.md#运行结构) · [本机存储与恢复](docs/ARCHITECTURE.md#持久化与恢复) · [独立知识服务部署](docs/KNOWLEDGE.md#服务部署)
