# 在开发容器中运行 AgentAgora

这个示例把 TUI、Daemon、引擎和作业放进同一个 Linux 容器。它与 [Remote 中继](../../remote/compose.yaml) 相互独立。也可以继续[在本机运行](../../README.md#启动)。

## 打开工作区

在本目录运行。将项目路径改为已有的 Git 工作目录。示例使用镜像中的 `node` 用户，先确认它可以写入挂载的目录。建议每个项目使用独立 Compose 项目名，避免不同目录在容器内共用同一个 `/workspace` 登记。

```sh
export AGORA_PROJECT=/absolute/path/to/project
export COMPOSE_PROJECT_NAME=agora-dev-example
docker compose config --quiet
docker compose build
docker compose up -d
docker compose exec agora bash
```

容器内的工作目录为 `/workspace`，Agora 源码和构建输出在 `/opt/agora`。自行安装并登录至少一种引擎 CLI（`codex`、`agy` 或 `claude`），只提供当前项目需要的 Git 和引擎凭据。需要 npm 全局安装时，目录已设在当前用户的 `~/.local`。在容器内核对环境并打开 TUI。

```sh
git status --short
agora doctor
agora
```

退出 TUI 后容器继续运行。再次进入可直接用 `docker compose exec agora agora`。在 TUI 内分享工作区时保持该会话在线。停止容器前先处理运行中的任务。默认卷持久化 `AGORA_HOME`，保留任务和工作区记录。重建时需要重新准备未持久化的引擎、登录和依赖。不要删除仍需使用的卷。

## 访问范围

- 只挂载选定的项目。容器内写入会修改宿主机上的同一份文件。不要把整个家目录、Docker Socket 或无关生产凭据带入容器。推送会作用于真实的远端仓库。查看 [Docker 挂载说明](https://docs.docker.com/engine/storage/bind-mounts/)。
- 需要更严格的隔离时，在独立卷或虚拟机里使用项目副本和独立账号。运行不熟悉的项目时，首次打开可指定容器内项目目录之外的 `--config` 文件。
- 硬件任务按宿主机驱动和容器运行时要求，单独挂载需要的 GPU/NPU 设备与运行库，先在容器内验证设备可用。默认示例不映射设备，不开启特权模式。

## 无凭据冒烟测试

无需启动真实引擎。使用一个空的测试项目目录、独立的 Compose 项目名及其新建卷。在本目录执行下列命令，验证构建、模拟引擎、临时 Git 远端和卷持久性。测试使用容器内临时目录，未向外部仓库提交。

```sh
export AGORA_PROJECT="$(mktemp -d)"
export COMPOSE_PROJECT_NAME="agora-check-$$"
docker compose build
docker compose run --rm -T agora sh -ec 'agora help && cd /opt/agora && pnpm exec vitest run packages/core/src/__tests__/autonomy.test.ts && touch "$AGORA_HOME/volume-check"'
docker compose run --rm -T agora sh -ec 'test -f "$AGORA_HOME/volume-check" && test "$(id -u)" -ne 0'
```
