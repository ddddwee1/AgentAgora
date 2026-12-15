# AgentAgora

在一个终端里管理多个本地项目。Chief 负责接收目标和验收，项目 PM 可以直接完成任务或按需创建 Worker。支持 Codex、AGY，也可以只安装其中一种。

要在本仓库开发 Agora 本身，请直接看 [用 Agora 开发 Agora](#用-agora-开发-agora)。要从手机或另一台电脑操作本地会话，请看 [Remote 网页控制](#remote-网页控制)。

## 启动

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
- `agora setup` 通过只读规划轮次生成团队配置。Daemon 校验配置并写文件，Chief 可以按要求调整新目标的预算，不能通过团队配置更改审批和隔离策略。手动锁定的型号和配额耗尽时的重选仍由用户控制。
- `cross-review` 会在普通项目派单时自动创建开发和独立审核两项任务，复用现有 `review` 预设。PM 验收作者的固定版本后，审核人收到版本和核验说明并提交独立报告，PM 再验收报告。开启轮换后，每次新派单互换角色，重试同一任务不会换人。也可让 Chief 把协作模式改回 `direct`。独立审核以只读方式进行。审核报告和 Git 合并分别记录。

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

- `rootDir` 是允许写入的仓库或子目录。单仓多模块要在仓库根目录启动。已有项目保留登记时的根目录，调整职责不会扩大权限。
- `focusPaths` 是相对于该根目录的文件或目录列表，供 Chief 派单和验收使用。一个 PM 可以同时更新本模块、相关包、根目录测试与锁文件。Git 能识别的跨模块改动会附在验收证据中。
- 单个写入者直接使用当前目录。执行纯分析时可选择网页「只读分析」，在 TUI 输入 `/run --read-only 检查包依赖`，或运行 `agora run "检查包依赖" --read-only`。只读任务不占目录写锁，也不创建副本。

**并行开发**。同一目标内有多名可并行的写入者时，Agora 会为干净、已有提交且位于本地分支上的 Git 仓库创建独立 Worktree。PM 可直接执行，Worker 也可使用独立副本。未提交修改、分离 HEAD、非 Git 目录或仅登记了包子目录时，同一目录的写入串行执行。相互包含的目录也不能同时写入。不同仓库可同时工作。

新副本按根目录 `pnpm-lock.yaml` 和仓库内的 `package-lock.json` 安装依赖，不运行安装脚本。其他构建环境由执行成员按项目要求准备。每个写入者提交自己的文件，验收人审核固定提交。审核通过后，Agora 依次合入原分支，把副本快进到合并版本，要求执行成员在隔离环境中重新运行集成检查并提交证据。新版本验收通过后才通知依赖方。成功完成的自动副本会清理。手动分配的副本和 `/compare` 候选仍由用户或 PM 决定如何整合。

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

- `chat` 用于讨论和配置。执行目标用 `run`，由 Chief 派单。已指定 `--project` 时直接交给该项目 PM。普通讨论和设置模型均不创建 Wave。
- `--create-workers` 在派发前创建明确要求的成员。使用相同 ID 重试不会重复建员。可用 `--command-id <id>` 重放相同的立项请求。
- 需要逐次审批时，在工作区 YAML 的 `runtime` 下设置 `defaultPermissionMode: ask`，再重启空闲的本机服务。重新载入工作区时，显式指定的模式优先于已保存的设置。成员单独指定的模式优先于工作区设置。
- `yolo` 使用引擎的自动模式。引擎仍发出工具请求时，Agora 优先选择「允许一次」，无需人工点击。引擎只提供永久授权时不会擅自修改个人设置。只读规划、目录隔离、角色边界和共享资产发布策略独立生效。需要业务判断的问题仍由用户答复。
- 关闭 TUI 只会断开客户端。用 `agora workspace list` 查看工作区，`agora status --wave <id>` 查询结果，`agora run --wave <id>` 继续执行。使用命名工作区时记得加上对应的 `--workspace`。
- 默认数据目录为 `~/.agora`。设置 `AGORA_HOME` 可使用独立的 Daemon、工作区和状态目录。用 `agora daemon stop` 停止空闲服务。重启时从 SQLite 恢复成员、审批、任务、写锁和待重选的模型。

### 长任务和审核

新目标默认不限制总轮数和活跃时长。计数仍会记录。并发数、模型配额、等待超时以及手动暂停和取消分别生效。要设置上限或取消之前指定的上限，可以直接告诉 Chief，也可在工作区配置中设置。修改只影响新目标，已结束的 Wave 保留原始记录。

~~~yaml
runtime:
  waveBudget:
    maxTotalTurns: null
    maxDurationMin: null
    maxParallelBranches: 4
~~~

前两项填正数即可限额，填 `null` 表示不限制。普通任务用 `direct`，PM 可亲自完成，交由 Chief 验收。需要不同模型独立检查时选择 `cross-review`。多份交付可以在同一轮交给同一位验收人检查，每份都有独立结论。自动合并仍需验证合并后的版本。

在 `yolo` 下，Codex 只为内置 Agora 桥接服务设置交付和提交工具的自动授权。只读轮次仅允许自动交付。提交仍需持有该任务的目录写锁。受限环境中的 Unix 套接字测试若报 `listen EPERM`，应记录受限项并在本机复验，不能把它算作通过。发布前可用自开发模式的「测试并升级」在独立目录跑完整测试。

## 工作区和模型

按 `p` 打开「引擎与角色预设」。点击一行修改并发送，保存到当前工作区的 `agora.config.yaml` 或初始化时给定的 `--config` 文件。也可以在网页左下角编辑，选择「跟随引擎」可清除该角色的型号覆盖。打开模型页、重新进入工作区和提交消息时会重新读取模型配置。给 Chief 改型号不需要先发消息，也不创建模型会话。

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

1. 在本机项目目录启动 `agora`，点顶栏「Remote」再点「开启分享」。键盘可按两次大写 `R`。每个 TUI 独立选择，初始状态均为关闭。
2. 在 [Agora Remote](https://agora.ddwe.net) 登录。桌面端在顶部选择会话。手机端点左上角切换成员，点右上角打开「工作区概览」，可切换会话、查看完整模型名和思考强度、升级或退出登录。对话、任务、模型、团队预览、消息、历史、答复、审批及工作区命令都由本机执行。
3. 在 TUI 中关闭分享或退出该 TUI，浏览器就不再能访问该会话。已提交的本机任务继续运行。临时断网期间，只要仍处于分享状态，TUI 会尝试重连。浏览器退出登录会关闭对应的网页连接。

手机回车换行，点发送按钮提交。桌面端 Enter 发送、Shift+Enter 换行。对话显示成员消息，工具日志和思考片段不会进入正文。流式草稿在收到定稿时原位收束。

网页和 TUI 都支持 Markdown 对话和历史记录，包括标题、强调、引用、列表、链接、代码块和表格。网页可一键复制代码，长代码和宽表格可单独左右滑动。终端会按窗口宽度换行，过宽的表格会按字段显示。原始 HTML 以文本显示，网页中的外部图片以链接显示。

只向可信的服务分享。登录者可读取已分享的输出、调度本机任务和处理审批。中继会处理明文应用消息，传输使用 TLS。请用独立长密码。开启远程访问、管理本机服务、登记工作区外的目录及管理全局共享资产均在本机完成。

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

将 `remote/` 的部署文件和单独的校验文件安全传到中继主机。将校验文件放在构建目录外，确保容器内的 UID 1000 仅可读取它。在中继主机的 `remote/` 下启动。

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
| 点击输入框或「对话」 | Enter 或 i | 和 Chief 讨论，或交给 Chief 派单 |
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

### v0.3.1 首次启动与再次进入

第一次创建开发分支时运行 `git switch -c dev/agora`。如果分支已经存在，运行 `git switch dev/agora`。当前已在该分支时可以跳过这一步。

在仓库根目录运行以下命令。第一次和以后启动都用同一条命令。

```sh
agora --self-dev
```

首次启动会自动创建 `agora.dev.yaml`，该文件已被 Git 忽略，无需预先创建或传入 `--config`。再次启动会复用已有配置。顶栏应显示 `agora-dev`。首次只看到 Chief 和 `main/pm` 是正常的，团队分工会在应用配置后出现。

如果有多个源码副本，为每个副本取不同的工作区名，例如 `agora --self-dev --workspace agora-lab`。后续进入该副本时沿用同一个名称。

<details>
<summary>仍在使用 v0.1，或遇到 ENOENT 找不到 agora.dev.yaml</summary>

v0.1 的 `--config` 需要一个已经存在的文件。若 `agora help` 没有列出 `--self-dev`，可先用以下命令启动普通工作区。已有文件会保留。

```sh
test -e ./agora.dev.yaml || printf 'version: 1\n' > ./agora.dev.yaml
agora --workspace agora-dev --config ./agora.dev.yaml
```

v0.1 可以开发和分享工作区。要使用下方的受控升级功能，请换用 v0.3，并在旧版后台空闲时运行 `agora daemon stop`，再用 `agora --self-dev` 启动。

</details>

### 配置团队并连接 Remote

1. 按 `p` 核对各角色的模型和思考强度，按 Esc 返回。
2. 按 `t` 或点击「配置」，输入分工要求，点「预览」。核对后点「应用配置」，确认发送。
3. 在浏览状态按两次大写 `R`，或点击「Remote」再点「开启分享」。看到「Remote 在线」后，保持 TUI 运行，在 [Agora Remote](https://agora.ddwe.net) 登录并选择 `agora-dev`。如果显示「未配对」，见 [Remote 网页控制](#remote-网页控制)。

也可以先开启分享，再从网页配置团队。下面是一份分工示例。

> 这是一个 pnpm Monorepo。请让 core、cli、remote 三位 PM 共用仓库根目录，分别负责 packages/core 与 packages/protocol、packages/cli、remote。用 focusPaths 标记职责。单个改动可跨包更新 tests 和锁文件。独立需求可分配给多位 PM 并行执行。先预览配置，不修改业务代码。

核对预览中的根目录和分工。应用后可先用只读任务检查依赖，再尝试跨包修改。已有团队如果按包子目录限定了权限，可以从同一源码根目录用新的工作区名预览仓库级分工。

### 升级后继续工作

打开本地 TUI 的「Remote」并开启分享，再登录网页。要让当前版本开发下一版，可以任选一种方式。

- 在网页选择「执行任务」，勾选「交付成功后升级」，确认提交。仅这一次成功交付会发起升级。任务失败、暂停或等待人工处理时不会自动升级。
- 已完成修改时，点击网页顶栏的「测试并升级」（手机端在右上角的「工作区概览」内），或在自开发 TUI 里输入 `/upgrade`。
- 在可信的 AgentAgora 源码根目录运行 `agora upgrade`。如果由正在执行任务的模型调用，请使用 `agora upgrade --background` 提交后立即结束当前轮次，避免双方互相等待。

`--self-dev` 允许登录这次分享的用户构建并安装本机当前工作目录中的源码。只对可信仓库和可信登录者开启。普通分享不能调用升级入口。自开发模式不会自行开启 Remote，也不会自动提交、推送 Git 或部署服务器。

升级进程把 Git 管理的文件和未被忽略的新文件复制到临时目录，运行类型检查、离线测试和打包。如果测试期间源码改变或检查失败，当前程序保持运行。通过后，使用同一个 `AGORA_HOME` 的所有工作区会暂停新调度，等待正在执行的轮次结束。等待期间仍可处理审批。程序备份已关闭的数据库，启动候选版本，验证工作区和终端界面。验证失败就恢复原版本。相同构建会跳过切换。

受控重启会重新打开原终端，续跑被升级打断且仍可执行的目标。主动退出终端或关闭分享后不会自动重新分享。升级前已开启的分享在浏览器保持登录、网络正常时回到原会话和成员。原生模型上下文能否续接取决于引擎。暂停、待确认、待重选和执行结果未知的工作保留原处理入口。电脑关机时任务无法转到服务器执行。

```sh
agora --version
agora upgrade status
agora upgrade status --json
```

详细构建日志在 `$AGORA_HOME/upgrade.log`，默认目录是 `~/.agora`。升级进程异常中断时，重新运行 `agora upgrade` 先恢复未完成的事务。也可用 `agora upgrade --package <本机发布包.tar.gz>` 安装自行验证的可信发布包，这种方式跳过源码构建和测试。网页不接受发布包路径或下载地址。

### 单独测试开发版

```sh
pnpm typecheck
pnpm test
pnpm test:regression
npm --prefix remote ci --ignore-scripts
pnpm test:remote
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
