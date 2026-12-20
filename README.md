# Quadlet Manager

单二进制 Web 编辑器，只读写指定目录下的 Podman Quadlet 文件，不调用 Podman 或 systemctl。支持 `.container`、`.pod`、`.network`、`.volume`、`.image`、`.build`、`.kube` 和 `.artifact`。

- 按类型新建文件，按文件名、服务名、容器名、镜像或网络筛选。
- 文件编辑器提供语法高亮、行号、字段和值补全、本地单元引用、基础检查和错误定位。支持 Ctrl + Space 补全、Tab 采纳、Ctrl / ⌘ + S 保存。
- 配置库支持按中文用途、字段名、示例和配置段检索。Ctrl / ⌘ + K 打开，编辑时默认筛选适用项。端口映射、卷挂载和环境变量可分项填写。插入时自动补齐缺少的段，已有单值只定位，不覆盖。
- 补全和诊断会提示字段所属段。可将错放的配置移到目标段，同名字段按段显示不同用途。systemd 字段覆盖服务单元的 [Unit]、[Service]、[Install] 段，具体支持情况取决于 systemd 和 Podman 版本。
- 根据当前草稿生成中文摘要，显示光标所在配置项的作用。展开逐项说明可按行定位。字段表参考 [Podman Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)、[systemd.unit](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)、[systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)、[systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)、[systemd.kill](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html) 和 [systemd.resource-control](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)。
- 检查端口映射、资源重名、重复挂载、未找到的本地引用、依赖互斥、启动顺序环和部分字段组合。提示不阻止保存，基础语法和必填字段错误除外。
- 依赖图按 `[Unit]` 中的 `After` 和 `Before` 分批。引入方式由 `[Install]` 和拉起关系推导。分析不包含生成器的隐式依赖、其他目录和 drop-in 配置。
- 依赖面板支持增删单项依赖，也可以在添加 `Requires`、`Wants`、`BindsTo` 时同时添加 `After`。新增顺序关系时检查本地依赖环。
- 新建不覆盖已有文件。保存采用版本校验与原子替换，保留属主、权限和 LF 或 CRLF 换行格式。文件限 UTF-8，最大 1 MiB。符号链接仅允许指向同目录下同类型的普通文件。

静态分析只使用当前草稿和已读取的目录信息，不探测运行状态、实际端口占用或宿主机路径。撤销修改恢复本次打开或保存时的内容。

## 构建 / 运行

```bash
cargo build --locked --release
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

- push / PR：`cargo fmt --check`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked`、`node --test tests/`。
- push 到 master 或打 `v*` tag：构建 amd64 + arm64 镜像推送到 ghcr（master → `latest`，tag → 版本号）。
- `v*` tag：把两个架构的静态二进制上传到 GitHub Release。

## 安全

没有认证，默认只监听 127.0.0.1。

## API

| 方法 | 路径 | 请求或响应 |
|---|---|---|
| GET | `/api/graph` | 单元、版本、依赖、批次、推算的引入方式、顺序环和诊断。支持 `If-None-Match` |
| GET | `/api/units/{file}/file` | 返回 `{"content","version"}` |
| POST | `/api/units/{file}/file` | 提交 `{"content"}`，创建成功返回 201，重名返回 409 |
| PUT | `/api/units/{file}/file` | 提交 `{"content","version"}`，版本冲突返回 409 |
| POST | `/api/units/{file}/deps` | 提交 `{"op":"add","directive":"Wants","target":"db.service","with_after":true,"version":"…"}`，成功返回 204 |

`file` 包含扩展名。依赖操作支持 `add` 和 `remove`，指令支持 `Requires`、`Wants`、`BindsTo`、`PartOf`、`After` 和 `Before`。`with_after` 默认为 `false`。兼容未提供 `version` 的依赖请求，此时直接编辑磁盘上的最新内容。
