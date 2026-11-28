# Quadlet Manager

单二进制的 Web 服务（Rust，前端打包进二进制），用于分析和编辑 podman Quadlet `.container` 文件的依赖关系。只读写目录中的文件，不调用 `systemctl`。

- 启动顺序图：按 `After=` / `Before=` 把单元分成启动批次，每批一列；`Requires` / `BindsTo`、`Wants`、`PartOf`、仅 `After` / `Before` 分色显示，两个单元之间没有先后顺序时画虚线。没有依赖关系的单元单独列出。
- 诊断：`After` / `Before` 成环、拉起依赖却没有定先后顺序、无法分析的文件。
- 自启分析：由 `[Install]` 段和 `Requires` / `Wants` / `BindsTo` 推导每个单元是开机自启、随依赖启动还是不自启。
- 增删依赖：只改 `[Unit]` 段的对应行，保留注释、顺序和换行符；原子替换写入，保留文件权限和属主。
- 原始文件编辑器：保存前校验包含 `[Container]` 段；文件在磁盘上已被改动时拒绝覆盖。
- 按单元名、镜像、网络筛选；跟随系统浅色 / 深色主题。

修改只写入文件，需在宿主机 `systemctl daemon-reload` 并重启相应单元后生效。

## 构建 / 运行

```bash
cargo build --release
QM_QUADLET_DIR=/etc/containers/systemd ./target/release/quadlet-manager
# 打开 http://127.0.0.1:8600
```

| 变量 | 默认值 | 说明 |
|---|---|---|
| `QM_QUADLET_DIR` | `/etc/containers/systemd` | Quadlet 文件目录 |
| `QM_LISTEN` | `127.0.0.1:8600` | 监听地址 |

## 容器方式运行

CI 把多架构镜像（amd64 / arm64，`scratch` + musl 静态二进制）推到 `ghcr.io/dream10201/quadlet_manager`。可直接使用仓库里的 [quadlet-manager.container](quadlet-manager.container)，或：

```bash
podman run -d --name quadlet-manager \
  -p 127.0.0.1:8600:8600 \
  -v /etc/containers/systemd:/etc/containers/systemd \
  ghcr.io/dream10201/quadlet_manager:latest
```

## CI

`.github/workflows/build.yml`：

- push / PR：`cargo fmt --check`、`cargo clippy -- -D warnings`、`cargo test`、`node --test tests/`。
- push 到 master 或打 `v*` tag：构建 amd64 + arm64 镜像推送到 ghcr（master → `latest`，tag → 版本号）。
- `v*` tag：把两个架构的静态二进制上传到 GitHub Release。

## 安全

没有认证，默认只监听 127.0.0.1。

## API

- `GET /api/graph`：全部单元及其依赖、启动批次、自启状态，顺序环，无法分析的文件
- `GET /api/units/<f>.container/file`：读取原始文件，返回 `{"content", "version"}`
- `PUT /api/units/<f>.container/file` `{"content", "version"}`：写回原始文件；`version` 与磁盘不一致时返回 409
- `POST /api/units/<f>.container/deps` `{"op":"add|remove","directive":"Requires|Wants|BindsTo|PartOf|After|Before","target":"xxx.service"}`
