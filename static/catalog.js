import { systemd } from "./systemd.js";
import { fields, meaning } from "./reference.js";
import { groupOf, inspect, sectionsFor } from "./quadlet.js";

const examples = {
  "镜像与构建": {
    Image: "docker.io/library/nginx:alpine", Rootfs: "/srv/app/rootfs", AutoUpdate: "registry",
    Pull: "missing", Policy: "missing", Retry: "3", RetryDelay: "5s", ImageTag: "localhost/app:1.0",
    File: "./Containerfile", SetWorkingDirectory: "unit", BuildArg: "VERSION=1.0", Target: "production",
    ForceRM: "true", IgnoreFile: "./.containerignore", Arch: "amd64", OS: "linux", Variant: "v8",
    AllTags: "false", Artifact: "registry.example.org/team/config:v1", Quiet: "true",
    AuthFile: "/etc/containers/auth.json", CertDir: "/etc/containers/certs.d/registry.example.org",
    TLSVerify: "true", Creds: "registry-user:password", DecryptionKey: "/etc/containers/keys/image.pem",
  },
  "网络与端口": {
    PublishPort: "127.0.0.1:8080:80/tcp", Network: "bridge", NetworkAlias: "web", NetworkName: "app-net",
    HostName: "web", AddHost: "db.internal:192.0.2.10", ExposeHostPort: "8080/tcp",
    DNS: "192.0.2.53", DNSOption: "timeout:2", DNSSearch: "example.org", HttpProxy: "false",
    IP: "10.88.0.20", IP6: "fd00::20", Subnet: "10.88.0.0/24", Gateway: "10.88.0.1",
    IPRange: "10.88.0.128/25", IPv6: "true", Internal: "true", DisableDNS: "false",
    InterfaceName: "podman1", IPAMDriver: "host-local", NetworkDeleteOnStop: "false",
    Driver: "bridge", Options: "mtu=1500",
  },
  "存储与挂载": {
    Volume: "/srv/app/data:/data:ro", Mount: "type=bind,source=/srv/app,target=/app,ro",
    Tmpfs: "/tmp:rw,size=64m", ReadOnly: "true", ReadOnlyTmpfs: "true", ImageVolume: "anonymous",
    VolumeName: "app-data", Device: "/srv/app/data", Copy: "true", GID: "1000", UID: "1000",
    SetMountsDependency: "Requires",
  },
  "环境与命令": {
    Environment: "TZ=Asia/Shanghai", EnvironmentFile: "./app.env", EnvironmentHost: "false",
    Timezone: "Asia/Shanghai", Exec: "serve --port 8080", Entrypoint: "/usr/local/bin/app",
    WorkingDir: "/app", User: "1000", Group: "1000", GroupAdd: "1001",
    Secret: "app-token,type=mount", Umask: "0027", ContainersConfModule: "app.conf",
    GlobalArgs: "--log-level=warn", PodmanArgs: "--init",
  },
  "启动与依赖": {
    DefaultDependencies: "true",
    StopTimeout: "30", StopSignal: "SIGTERM", Notify: "healthy", RunInit: "true", StartWithPod: "true",
    ReloadCmd: "/usr/local/bin/app reload", ReloadSignal: "SIGHUP", ExitPolicy: "stop",
  },
  "健康与日志": {
    HealthCmd: "curl -f http://localhost:8080/health", HealthInterval: "30s", HealthTimeout: "5s",
    HealthRetries: "3", HealthStartPeriod: "20s", HealthOnFailure: "kill", HealthStartupCmd: "test -f /tmp/ready",
    HealthStartupInterval: "2s", HealthStartupRetries: "10", HealthStartupSuccess: "2", HealthStartupTimeout: "3s",
    HealthLogDestination: "local", HealthMaxLogCount: "10", HealthMaxLogSize: "1024",
    LogDriver: "journald", LogOpt: "max-size=10mb",
  },
  "资源限制": {
    Memory: "512m",
    ShmSize: "128m", PidsLimit: "512", Ulimit: "nofile=4096:65536",
    CgroupsMode: "split",
  },
  "权限与隔离": {
    NoNewPrivileges: "true", UserNS: "keep-id", AddDevice: "/dev/dri/renderD128", AddCapability: "CAP_NET_BIND_SERVICE",
    DropCapability: "CAP_NET_RAW", AppArmor: "app-profile", GIDMap: "0:100000:65536", UIDMap: "0:100000:65536",
    SubGIDMap: "app", SubUIDMap: "app", Mask: "/proc/kcore", Unmask: "/proc/keys",
    SeccompProfile: "/etc/containers/seccomp.json", SecurityLabelDisable: "false", SecurityLabelNested: "false",
    SecurityLabelFileType: "container_file_t", SecurityLabelLevel: "s0:c10,c20", SecurityLabelType: "container_t",
    Sysctl: "net.ipv4.ip_unprivileged_port_start=1024",
  },
  "名称与编排": {
    ContainerName: "web", ServiceName: "app-web", Pod: "app.pod", PodName: "app",
    Yaml: "./deployment.yaml", ConfigMap: "./configmap.yaml", KubeDownForce: "false", ExitCodePropagation: "all",
    Annotation: "org.example.team=web", Label: "app=web",
  },
};

const overrides = {
  "Volume.Driver": "local", "Volume.Type": "none", "Volume.Options": "bind", "Volume.Image": "docker.io/library/alpine:latest",
  "Image.ImageTag": "registry.example.org/team/app:v1", "Build.Secret": "id=token,src=/run/secrets/token",
  "Kube.SetWorkingDirectory": "yaml",
  "Network.PodmanArgs": "--opt=mtu=1500",
  "Pod.PodmanArgs": "--share=net", "Volume.PodmanArgs": "--opt=type=tmpfs", "Build.PodmanArgs": "--no-cache",
  "Kube.PodmanArgs": "--replace", "Image.PodmanArgs": "--quiet", "Artifact.PodmanArgs": "--quiet",
};

const aliases = {
  StateDirectory: "状态目录 数据目录 持久化数据 应用数据 保存数据 /var/lib %S",
  RuntimeDirectory: "临时目录 运行目录 /run %t", LogsDirectory: "日志文件夹 /var/log %L",
  CacheDirectory: "缓存路径 /var/cache %C", ConfigurationDirectory: "配置路径 /etc %E",
  WantedBy: "开机自启 开机启动 开机自动启动 自启动 启用", Restart: "自动重启 重启策略 崩溃重启",
  RestartSec: "重启间隔 延时", PublishPort: "端口映射 映射端口 端口转发 开放端口 端口绑定",
  Network: "主机网络 宿主机网络 联网 网桥", Volume: "目录挂载 挂载目录 路径映射 数据持久化 数据卷",
  Environment: "环境变量 变量设置", EnvironmentFile: "环境变量文件 env文件",
  Image: "容器镜像 镜像地址 镜像名称", AutoUpdate: "自动更新 自动升级", HealthCmd: "健康检查 健康检测 探活",
  Memory: "内存限制 限制内存", MemoryMax: "内存限制 限制内存", CPUQuota: "限制CPU CPU限制",
  AllowedCPUs: "绑定CPU CPU绑核", User: "用户身份 UID", AddDevice: "设备映射 硬件直通 GPU",
  Secret: "密码 密钥 令牌", ReadOnly: "只读模式", Timezone: "时区 tz", Exec: "启动命令 运行命令",
  After: "启动顺序 等待服务", LogDriver: "日志驱动", ShmSize: "共享内存",
};

const repeatable = new Set((
  "AddCapability AddDevice AddHost Annotation ContainersConfModule DNS DNSOption DNSSearch DropCapability Environment " +
  "EnvironmentFile ExposeHostPort GIDMap GlobalArgs GroupAdd Label LogOpt Mount Network NetworkAlias PodmanArgs " +
  "PublishPort Secret Sysctl Tmpfs UIDMap Ulimit Volume ConfigMap Yaml Gateway IPRange Subnet BuildArg"
).split(" "));

export const categories = [...new Set([...Object.keys(examples), ...Array.from(systemd.values(), (option) => option.category)])];
const byKey = new Map();
for (const [category, group] of Object.entries(examples)) {
  for (const [key, example] of Object.entries(group)) byKey.set(key, { category, example });
}

const normalize = (s) => s.toLowerCase().replace(/[\s_=\[\].-]/g, "");
export const catalog = [...fields].flatMap(([section, keys]) => keys.map((key) => {
  const id = section + "." + key;
  const option = systemd.get(key);
  const native = option?.section === section;
  const base = native ? option : byKey.get(key);
  const category = section === "Volume" ? "存储与挂载" : base.category;
  const example = overrides[id] ?? base.example;
  const description = meaning(section, key);
  const multiple = native ? option.multiple : repeatable.has(key) || id === "Build.ImageTag" || id === "Kube.AutoUpdate";
  const keywords = normalize([section, key, description, category, aliases[key] ?? "", example, native ? "systemd." + option.page : "Quadlet"].join(" "));
  return { id, section, key, category, example, description, multiple, keywords };
}));

export function searchCatalog({ file, scope, category, query = "" }) {
  const valid = file && sectionsFor(file);
  const terms = query.trim().split(/\s+/).map(normalize).filter(Boolean);
  const matches = catalog.filter((item) => {
    if (scope === "current" && !valid?.includes(item.section)) return false;
    if (scope && scope !== "current" && item.section !== scope) return false;
    if (category && item.category !== category) return false;
    return terms.every((term) => item.keywords.includes(term));
  });
  const first = file && groupOf(file);
  const rank = (item) => {
    const name = item.key.toLowerCase();
    const score = !terms.length ? 0 : name === terms[0] ? 0 : name.startsWith(terms[0]) ? 1 :
      aliases[item.key]?.toLowerCase().includes(terms[0]) ? 2 : 3;
    return score * 2 + (item.section === first ? 0 : 1);
  };
  return matches.sort((a, b) => rank(a) - rank(b));
}

export function planInsertion(text, file, entries, item, value, raw) {
  const { section, key, multiple } = item;
  const order = sectionsFor(file);
  if (!order.includes(section)) return { error: "此配置段不适用于当前文件" };
  const lines = text.split("\n");
  const offset = (row) => {
    let start = 0;
    for (let i = 0; i < row; i++) start += lines[i].length + 1;
    return start;
  };
  const prior = entries.filter((e) => e.section === section && e.key === key);
  const last = prior.at(-1);
  const active = prior.slice(prior.findLastIndex((e) => !e.value) + 1);
  const existing = multiple ? active.find((e) => e.value === value ||
    (["Unit", "Install"].includes(section) && e.value.split(/\s+/).includes(value))) : last;
  if (existing && (existing.value || existing.end !== existing.line)) return { locate: existing.line };
  if ((!raw && !value.trim()) || /[\r\n\0]/.test(value) || value.trimEnd().endsWith("\\")) {
    return { error: "请填写完整的单行配置值" };
  }
  if (!multiple && last) {
    if (raw?.includes("\n")) return { error: "目标段已存在同名空值，请先核对配置" };
    const at = offset(last.line) + lines[last.line].length;
    return { at, insert: value, select: at, line: last.line };
  }

  const directive = raw ?? key + "=" + value;
  const anchor = entries.findLast((e) => e.section === section);
  let at, prefix, suffix;
  if (anchor) {
    const line = anchor.end;
    if (lines[line].trimEnd().endsWith("\\")) return { error: "请先完成本段末尾的续行" };
    at = offset(line) + lines[line].length;
    prefix = "\n";
    suffix = "";
  } else {
    const next = entries.find((e) => !e.key && order.indexOf(e.section) > order.indexOf(section));
    const header = "[" + section + "]\n";
    const previous = next && entries.findLast((entry) => entry.end < next.line);
    if (previous) {
      at = offset(previous.end) + lines[previous.end].length;
      prefix = "\n\n" + header;
      suffix = text.startsWith("\n\n", at) ? "" : "\n";
    } else if (next) {
      at = next.line === 0 && text.startsWith("\uFEFF") ? 1 : offset(next.line);
      prefix = header;
      suffix = "\n\n";
    } else {
      if (text.trimEnd().endsWith("\\")) return { error: "请先完成文件末尾的续行" };
      at = text.length;
      const gap = !text || text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
      prefix = gap + header;
      suffix = !text || text.endsWith("\n") ? "\n" : "";
    }
  }
  const select = at + prefix.length + key.length + 1;
  const line = (text.slice(0, at) + prefix).split("\n").length - 1;
  return { at, insert: prefix + directive + suffix, select, line };
}

export function moveSetting(text, file, entry, destination) {
  const item = catalog.find((option) => option.section === destination.section && option.key === destination.key);
  if (!item || !sectionsFor(file).includes(item.section)) return { error: "当前文件不支持该配置段" };
  const lines = text.split("\n");
  const { line, end, value } = entry;
  const block = lines.slice(line, end + 1);
  block[0] = block[0].replace(/^(\s*)[^\s=]+/, (_, indent) => indent + item.key);
  if (entry.section === item.section) {
    if (!item.multiple && inspect(text, file).entries.some((e) => e.section === item.section && e.key === item.key && e.line !== line)) {
      return { error: "[" + item.section + "] 已有同名配置，请先核对" };
    }
    lines[line] = block[0];
    return { text: lines.join("\n"), line };
  }
  if (block.at(-1).trimEnd().endsWith("\\")) return { error: "请先完成续行" };
  lines.splice(line, end - line + 1);
  const rest = lines.join("\n");
  const remaining = inspect(rest, file).entries;
  const plan = planInsertion(rest, file, remaining, item, value, block.join("\n"));
  if (plan.error) return plan;
  if (plan.locate != null) {
    const other = plan.locate >= line ? plan.locate + end - line + 1 : plan.locate;
    return { error: "[" + item.section + "] 第 " + (other + 1) + " 行已有此项，未移动" };
  }
  return { text: rest.slice(0, plan.at) + plan.insert + rest.slice(plan.at), line: plan.line };
}
