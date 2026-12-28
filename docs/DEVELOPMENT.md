# 开发、部署与升级

[项目首页](../README.md) · [使用手册](GUIDE.md) · [系统架构](ARCHITECTURE.md)

| 目的 | 入口 |
| --- | --- |
| 在临时工作区测试源码 | [单独测试开发版](#单独测试开发版) |
| 用稳定版管理这个源码仓库 | [首次启动与再次进入](#首次启动与再次进入) |
| 配置 Remote 或管理多用户 | [自行部署](#自行部署) · [账号与迁移](REMOTE-MULTIUSER.md) |
| 更新本机或 Remote | [选择升级范围](#升级后继续工作) · [部署目标](#本机登记部署目标) · [恢复](#验证与恢复) |
| 部署独立知识服务 | [知识服务部署](KNOWLEDGE.md#服务部署) |

本机应用、Remote 和知识服务可以独立运行。`agora upgrade --full` 会推送 GitHub 并更新本机与 Remote。知识服务使用单独的 `pnpm build:knowledge` 和容器部署流程。

## 单独测试开发版

在 AgentAgora 仓库根目录安装工作区依赖并构建。运行命令前先查看 `package.json` 的 `packageManager` 字段，使用该版本的 pnpm。

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/cli/dist/bin.js help
```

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

## 用 Agora 开发 Agora

用已安装的 Agora 管理源码目录。先在 AgentAgora 仓库根目录运行 `agora help`，检查第一组命令中是否有 `--self-dev`。如果还没安装，请先按[启动](../README.md#启动)一节构建并解压本机发布包，把解压目录下的 `bin` 加入 `PATH`。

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
3. 在浏览状态按两次大写 `R`，或点击「Remote」再点「开启分享」。看到「Remote 在线」后，保持 TUI 运行，在 [Agora Remote](https://agora.ddwe.net) 登录并选择 `agora-dev`。如果显示「未配对」，见 [Remote 网页控制](GUIDE.md#remote-网页控制)。

也可以先开启分享，再从网页配置团队。下面是一份分工示例。

> 这是一个 pnpm Monorepo。请让 core、cli、remote 三位 PM 共用仓库根目录，分别负责 packages/core 与 packages/protocol、packages/cli、remote。用 focusPaths 标记职责。单个改动可跨包更新 tests 和锁文件。独立需求可分配给多位 PM 并行执行。先预览配置，不修改业务代码。

核对预览中的根目录和分工。应用后可先请成员分析依赖，再尝试跨包修改。已有团队如果按包子目录限定了权限，可以从同一源码根目录用新的工作区名预览仓库级分工。

## 升级后继续工作

在 `agora --self-dev` 启动的会话里，点击网页的「升级」。手机从右上角「工作区概览」进入。TUI 的 Remote 面板也提供升级按钮。配置部署目标后，面板默认选中「完整升级」，需要点击「开始完整升级」才会执行。

| 范围 | TUI | 仓库根目录下的命令 | 测试通过后的动作 |
|---|---|---|---|
| 完整升级 | `/upgrade full` | `agora upgrade --full` | 提交并推送代码，部署 Remote 和网页，更新本机并续跑 |
| 仅升级本机 | `/upgrade local` | `agora upgrade --local` | 安装本机发布包并接回原工作区 |
| 仅部署远端 | `/upgrade remote` | `agora upgrade --remote` | 用当前源码更新容器和网页，保留本机进程和 Git 状态 |

TUI 的 `/upgrade` 按面板默认选择执行。未配置部署目标时仅支持本机升级。命令行不带参数的 `agora upgrade` 始终只升级本机。由正在执行任务的模型发起时，追加 `--background` 后结束当前轮次，避免双方互相等待。

### 交付成功后自动完整升级

默认关闭。在升级面板点「开启」并确认，或在自开发 TUI 输入 `/upgrade auto on`。这会授权当前工作区后续符合条件的任务自动提交并推送到指定的 GitHub 分支，随后部署远端并更新本机。设置跨重启保留，仓库、工作区或部署目标变化后需要重新开启。用 `/upgrade auto off` 关闭。仅想用一次时，在网页发送消息前勾选「交付后升级」。

只处理从本次自开发 TUI 或其网页提交的新任务，包括对话中实际派单的任务。任务开始时工作区应干净，起点应与发布分支同步。交付成功、有源码变化且未出现并行提交任务时才会尝试升级。聊天、没有改动源码的分析、暂停、等待处理、部分成功和失败都不会触发发布。中途退出 TUI 后已提交的任务仍可执行，完成后可手动升级。

```sh
agora upgrade auto status --workspace agora-dev
agora upgrade auto on --workspace agora-dev
agora upgrade auto off --workspace agora-dev
```

### 本机登记部署目标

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

请先按[自行部署](#自行部署)启动中继，使用服务器目录 `/opt/agent-agora`、Compose 项目 `agent-agora`、服务 `remote`。单用户模式需要仓库外的 `/etc/agent-agora/remote.json`。多用户模式沿用当前容器的 `AGORA_ACCOUNTS` 及账号卷。SSH 需要可非交互连接、已确认主机密钥并能在部署目录及其父目录写入。服务器需要 Bash、Docker Compose、flock 和 curl。Git 使用本机已有授权。登录凭据、配对密钥、SSH 私钥都不要写入配置或仓库。

只为可信源码和可信操作人开启自开发分享。完整升级会发布当前分支中尚未推送的提交，以及工作区中未忽略的源码改动。构建前先检查新增历史、待发布文件和常见私密内容，指出文件和行号，推送前再查一次，并拒绝覆盖已有暂存、远端分叉和强制推送。扫描能识别常见服务的密钥格式、写在代码或配置里的密码和令牌、私钥、JWT 和本机路径，但无法识别所有敏感信息，请将私人文件放在仓库外。普通分享没有升级权限，网页不能指定服务器、仓库、分支或发布包路径。

### 验证与恢复

升级进程在临时源码副本运行类型检查、单元测试、回归测试和远端联调测试。远端先构建候选镜像并测试启动。完整升级推送成功后，若本机构建有变化，后台会等待各工作区的当前轮次结束，备份数据库并验证本机候选版本。切换容器后会从公网核对版本和网页文件，再激活本机版本。相同的本机构建会跳过重启。切换自检失败会尝试恢复原服务，已经推送到 GitHub 的提交会保留。恢复时先核对备份的校验值，再把备份移回原位，不需要额外的磁盘空间。被替换的文件改名为 `state.sqlite.<编号>.replaced`，留在工作区目录里，下一次升级成功后清理。工作区只剩这个文件时，后台不会新建空数据库，而是提示把它改回 `state.sqlite`。备份损坏或缺失，或者工作区目录无法写入时，该工作区保留现有数据库，中途移开的文件也会放回。其他工作区照常回滚，结果中会列出未恢复的工作区和原因。回滚后打不开的工作区也会列出，不会阻止原版本启动。备份和工作区不在同一个磁盘卷上时，改为复制。清理旧备份失败时只给出提示，不影响升级完成。

每个安装的版本在 `$AGORA_HOME/versions` 下占一个完整目录。升级成功后只保留新版本、上一个版本（回滚用）、最近安装的三个版本，以及仍有程序从中启动的版本，例如尚未切换的终端。其余旧版本删除，删除失败时只给出提示。经 `~/.local/bin/agora` 启动的命令在进程列表里只显示这个链接，看不出用的是哪个版本，最近三个版本为它们留有余地。无法列出正在运行的程序时，旧版本全部保留。

升级记录存在期间，只有升级进程会启动后台。其他命令和终端消息会提示等待，中断的升级须先运行 `agora upgrade` 完成恢复。`agora daemon stop` 始终可用。

原本开启的分享会随本机受控重启恢复。网页版本变化时，浏览器自动刷新，尝试接回原会话、成员和草稿。尚未送达的操作在接回后自动补发，已送达的不会重复执行。登录有效期为 8 小时。退出、过期、换号或从旧版迁移时，不会跨登录恢复草稿和未确认操作。主动关闭分享后不会自行开启。待审批、待重选和执行结果未知的任务保留处理入口。原生模型上下文能否续接取决于引擎。电脑关机时任务无法转到服务器执行。

```sh
agora --version
agora upgrade status
agora upgrade status --json
```

详细日志在 `$AGORA_HOME/upgrade.log`。升级进程异常中断时，重新运行 `agora upgrade` 先恢复未完成的事务。恢复之前不会启动后台服务，以免新内容被旧备份覆盖。也可用 `agora upgrade --package <本机发布包.tar.gz>` 安装自行验证的可信发布包，该方式跳过源码构建和测试。

## 自行部署

多人使用请按[多用户站点部署与管理](REMOTE-MULTIUSER.md)初始化 SQLite、签发邀请或迁移原账号。原有单用户站点仍可使用下列方式。新版客户端连接旧式单用户站点时，除 `AGORA_REMOTE_URL` 外，须显式设置 `AGORA_REMOTE_LEGACY_ORIGIN=https://你的域名` 才会向该站点发送旧的 `remote.key`。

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
