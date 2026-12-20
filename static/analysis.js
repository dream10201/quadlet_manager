import { fields, meaning, sections, placements, directoryHelp } from "./reference.js";

export const PULLS = ["Requires", "Wants", "BindsTo"];
const nameKeys = { container: "ContainerName", pod: "PodName", network: "NetworkName", volume: "VolumeName" };
const split = (text) => text.trim().split(/\s+/).filter(Boolean);
const stem = (file) => file.slice(0, file.lastIndexOf("."));
const kind = (file) => file.slice(file.lastIndexOf(".") + 1);
const literal = (value) => value && !/[%$]/.test(value);

function resource(unit) {
  const key = nameKeys[kind(unit.file)];
  if (!key) return null;
  const name = key === "ContainerName"
    ? unit.container_name || "systemd-" + stem(unit.service)
    : unit.resource_name || "systemd-" + stem(unit.file);
  return { key, name };
}

function serviceName(file, override) {
  if (override) return override + ".service";
  const suffix = kind(file);
  const base = stem(file);
  if (suffix === "container" || suffix === "kube") return base + ".service";
  return base.replace(/@$/, "") + "-" + suffix + (base.endsWith("@") ? "@" : "") + ".service";
}

function range(text) {
  if (!/^\d{1,5}(-\d{1,5})?$/.test(text)) return null;
  const [lo, hi = lo] = text.split("-").map(Number);
  return lo > 0 && hi >= lo && hi <= 65535 ? { lo, hi } : null;
}

export function portMapping(text) {
  if (!literal(text)) return null;
  const match = text.match(/^(?:(?:(\[[a-fA-F\d:.]+\]|[\d.]+):)?([\d-]*):)?([\d-]+)(?:\/(tcp|udp|sctp))?$/i);
  if (!match) return null;
  let [, ip = "", host, dest, protocol = "tcp"] = match;
  if (ip.startsWith("[")) {
    try { ip = new URL("http://" + ip).hostname; } catch { return null; }
  } else if (ip && (ip.split(".").length !== 4 || ip.split(".").some((part) => !part || +part > 255))) return null;
  const target = range(dest);
  const ports = host && host !== "0" ? range(host) : null;
  if (!target || (host && host !== "0" && (!ports || ports.hi - ports.lo !== target.hi - target.lo))) return null;
  return { ip, protocol: protocol.toLowerCase(), ports, host, dest };
}

function overlap(a, b) {
  if (!a.ports || !b.ports || a.protocol !== b.protocol) return false;
  if (a.ports.hi < b.ports.lo || b.ports.hi < a.ports.lo) return false;
  if (!a.ip || !b.ip || a.ip === b.ip) return true;
  const v6 = a.ip.startsWith("[");
  if (v6 !== b.ip.startsWith("[")) return false;
  const wildcard = v6 ? "[::]" : "0.0.0.0";
  return a.ip === wildcard || b.ip === wildcard;
}

function add(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

export function directoryIndex(units) {
  const files = new Map();
  const owners = new Map();
  const ports = new Map();
  const incoming = new Map();
  for (const unit of units) {
    files.set(unit.file, unit);
    add(owners, "ServiceName=" + unit.service, unit.file);
    const id = resource(unit);
    if (id) add(owners, id.key + "=" + id.name, unit.file);
    for (const raw of unit.ports ?? []) {
      const port = portMapping(raw);
      if (!port?.ports) continue;
      for (let i = port.ports.lo >> 8; i <= port.ports.hi >> 8; i++) add(ports, i, { file: unit.file, port });
    }
    for (const link of unit.links) add(incoming, link.target, { unit, link });
  }
  return { files, owners, ports, incoming };
}

function resolve(index, target) {
  if (index.files.has(target)) return index.files.get(target);
  const owners = index.owners.get("ServiceName=" + target);
  return owners?.length === 1 ? index.files.get(owners[0]) : null;
}

export function conflicts(unit, index, report) {
  const id = resource(unit);
  const checkName = (key, value) => {
    if (!literal(value) || value.includes("@.")) return;
    const other = index.owners.get(key + "=" + value)?.find((name) => name !== unit.file);
    if (other) report(key, value + " 与 " + other + " 同名，请检查 " + key);
  };
  checkName("ServiceName", unit.service);
  if (id) checkName(id.key, id.name);

  const local = [];
  for (const [i, raw] of (unit.ports ?? []).entries()) {
    const port = portMapping(raw);
    if (!port) {
      if (literal(raw)) report("PublishPort", "请检查地址、协议和端口范围。两端范围须等长，端口应在 1–65535 内", i);
      continue;
    }
    if (!port.ports) continue;
    const label = "宿主机端口 " + port.host + "/" + port.protocol;
    if (local.some((p) => overlap(p, port))) report("PublishPort", label + " 与本文件其他映射重叠", i);
    local.push(port);
    for (let bucket = port.ports.lo >> 8; bucket <= port.ports.hi >> 8; bucket++) {
      const hit = index.ports.get(bucket)?.find((entry) => entry.file !== unit.file && overlap(port, entry.port));
      if (!hit) continue;
      report("PublishPort", label + " 与 " + hit.file + " 的 " + hit.port.host + "/" + hit.port.protocol + " 可能冲突，请核对绑定地址和宿主机端口", i);
      break;
    }
  }
  if (unit.ports?.length && unit.networks.includes("host")) {
    report("PublishPort", "Network=host 已共享宿主机网络，请移除 PublishPort 或改用独立网络");
  }
  if (unit.ports?.length && unit.pod) report("PublishPort", "容器加入了 Pod，端口映射应写在 " + unit.pod + " 中");
  const excluded = new Set(unit.conflicts);
  for (const link of unit.links) {
    const pull = link.directives.find((key) => PULLS.includes(key));
    if (!pull) continue;
    const other = resolve(index, link.target);
    const mutual = other?.conflicts?.some((name) => name === unit.file || name === unit.service);
    if (excluded.has(link.target) || (other && (excluded.has(other.file) || excluded.has(other.service) || mutual))) {
      report(pull, pull + " 与 Conflicts 对 " + link.target + " 的要求相互矛盾", null, link.target);
    } else if (!link.ordered && link.target !== unit.file && link.target !== unit.service) {
      report(pull, pull + " 会拉起 " + link.target + "，未声明先后顺序。如需等待对方，请加 After", null, link.target);
    }
  }
}

function orderCycle(unit, index) {
  const previous = new Map();
  const queue = [unit];
  const before = new Map(unit.links.filter((link) => link.directives.includes("Before")).map((l) => [l.target, l.line]));
  function visit(from, to, line) {
    if (!to || previous.has(to.file)) return;
    if (to.file === unit.file) {
      if (from === unit) return;
      const path = [unit.file];
      for (let at = from.file; at !== unit.file; at = previous.get(at).from) {
        path.push(at);
        line ??= previous.get(at).line;
      }
      path.push(unit.file);
      return { line, path: path.reverse() };
    }
    previous.set(to.file, { from: from.file, line });
    queue.push(to);
  }
  for (const node of queue) {
    for (const link of node.links) {
      if (!link.directives.includes("After")) continue;
      const target = link.target === unit.service || link.target === unit.file ? unit : resolve(index, link.target);
      if (target !== unit && target?.file === unit.file) continue;
      const cycle = visit(node, target, link.line);
      if (cycle) return cycle;
    }
    for (const target of [node.file, node.service]) {
      if (node !== unit && before.has(target)) return visit(node, unit, before.get(target));
      for (const { unit: other, link } of index.incoming.get(target) ?? []) {
        if (other.file !== unit.file && link.directives.includes("Before")) visit(node, other);
      }
    }
  }
}

const restart = {
  no: "不自动重启", always: "正常退出或失败后均自动重启", "on-success": "正常退出后重启",
  "on-failure": "失败或超时后重启", "on-abnormal": "异常信号或超时后重启",
  "on-abort": "收到未捕获的异常信号后重启", "on-watchdog": "看门狗超时后重启",
};

function mount(value) {
  const [source, dest, options] = value.split(":");
  if (dest?.startsWith("/")) return { source, dest, options };
  if (source.startsWith("/")) return { source: "", dest: source, options: dest };
}

export function explain(entry) {
  const { section, key, value } = entry;
  if (!key) return Object.hasOwn(sections, section) ? sections[section] : "本地说明未收录这个段。";
  const description = meaning(section, key);
  if (!description && entry.places?.length) {
    return entry.places.map((p) => "[" + p.section + "] " + p.key + " · " +
      (directoryHelp(p.key, value, entry.group) || meaning(p.section, p.key))).join("\n");
  }
  if (!description) return "此段的本地字段表未收录该项，请核对拼写和目标版本。";
  const directory = directoryHelp(key, value, entry.group);
  if (directory) return directory;
  if (entry.places?.length > 1) {
    const others = entry.places.filter((p) => p.section !== section);
    return description + "\n" + others.map((p) => "[" + p.section + "] " + p.key + " · " + meaning(p.section, p.key)).join("\n");
  }
  if (key === "PublishPort") {
    const p = portMapping(value);
    if (p) return "将宿主机" + (p.ip ? " " + p.ip + " 的" : "默认绑定地址的") +
      (p.ports ? " " + p.host : "随机分配的端口") + " 映射到 " + p.dest + "，使用 " + p.protocol.toUpperCase() + "。";
  }
  if (key === "Network" && value === "host") return "直接共享宿主机网络，不使用独立端口映射。";
  if (key === "Network" && value === "none") return "不接入外部网络。";
  if (key === "Restart" && Object.hasOwn(restart, value)) return "此服务" + restart[value] + "。";
  if (key === "Volume" && mount(value)) {
    const { dest, options } = mount(value);
    return "挂载到 " + dest + (options?.split(",").includes("ro") ? "，只读。" : "，未指定只读。");
  }
  return description;
}

function summarize(group, unit, values, last) {
  const name = resource(unit)?.name;
  const image = last("Image");
  const mountCount = values("Volume").length + values("Mount").length + values("Tmpfs").length;
  const list = (items) => items.slice(0, 3).join("、") + (items.length > 3 ? " 等 " + items.length + " 项" : "");
  const text = [];
  switch (group) {
    case "Container":
      text.push("容器 " + name + (image ? " 使用镜像 " + image : last("Rootfs") ? " 使用本地根文件系统" : " 缺少镜像或根文件系统"));
      if (unit.pod) text.push("加入 " + unit.pod);
      break;
    case "Pod": text.push("定义共享资源的 Pod " + name); break;
    case "Volume": text.push("定义命名卷 " + name + "，驱动为 " + (last("Driver") || "默认值")); break;
    case "Network":
      text.push("定义网络 " + name + "，驱动为 " + (last("Driver") || "默认值"));
      if (values("Subnet").length) text.push("子网为 " + list(values("Subnet")));
      break;
    case "Build": text.push("从构建上下文生成镜像" + (last("ImageTag") ? " " + list(values("ImageTag")) : "，尚未指定标签")); break;
    case "Image": text.push(image ? "获取镜像 " + image : "尚未指定源镜像"); break;
    case "Artifact": text.push(last("Artifact") ? "获取 OCI 制品 " + last("Artifact") : "尚未指定 OCI 制品"); break;
    case "Kube": text.push("使用 " + values("Yaml").length + " 份 Kubernetes YAML 定义工作负载"); break;
  }
  if (unit.networks.length) text.push(unit.networks.includes("host") ? "共享宿主机网络" : "网络配置为 " + list(unit.networks));
  const ports = unit.ports.map(portMapping).filter(Boolean);
  if (ports.length) text.push("声明端口映射 " + list(ports.map((p) =>
    (p.ip ? p.ip + ":" : "") + (p.ports ? p.host : "随机端口") + " → " + p.dest + "/" + p.protocol)));
  if (mountCount) text.push("配置 " + mountCount + " 处挂载");
  if (last("HealthCmd")) text.push("配置了健康检查命令");
  if (last("AutoUpdate")) text.push("自动更新策略为 " + last("AutoUpdate"));
  const stateDirs = values("StateDirectory", "Service").flatMap(split);
  if (stateDirs.length) text.push("声明宿主机状态目录 " + list(stateDirs));
  const policy = last("Restart", "Service");
  if (Object.hasOwn(restart, policy)) text.push(restart[policy]);
  for (const [key, verb] of [["Requires", "要求拉起 "], ["BindsTo", "绑定到 "], ["Wants", "尝试拉起 "], ["After", "启动顺序排在以下单元之后 "], ["Before", "先于以下单元启动 "]]) {
    const targets = values(key, "Unit").flatMap(split);
    if (targets.length) text.push(verb + list([...new Set(targets)]));
  }
  const install = ["WantedBy", "RequiredBy", "UpheldBy"].flatMap((key) => values(key, "Install").flatMap(split));
  if (install.length) text.push("声明由 " + list(install) + " 引入");
  else if (["Container", "Pod", "Kube"].includes(group)) text.push("未声明安装目标");
  return text.join("。") + "。";
}

export function analyzeDraft(file, group, entries, sectionsAt, index, report) {
  const active = new Map();
  for (const entry of entries) {
    const { key, value, section, line } = entry;
    if (!key) continue;
    const id = section + "." + key;
    if (!value && section !== "Unit") active.delete(id);
    else if (value) add(active, id, entry);
    entry.group = group;
    entry.places = placements(group, key);
    const here = entry.places.find((place) => place.section === section);
    if (!here && entry.places.length) {
      const where = entry.places.map((place) => "[" + place.section + "]").join(" 或 ");
      report(line, key + " 应写在 " + where, false, entry);
    } else if (here && here.key !== key) {
      report(line, "请检查大小写，[" + section + "] 中应写 " + here.key + "=", false, entry);
    } else if (!here && fields.has(section)) {
      const outside = [...fields].filter(([, keys]) => keys.includes(key)).map(([name]) => "[" + name + "]");
      if (outside.length) report(line, key + " 属于 " + outside.join(" 或 ") + "，不适用于此文件类型");
      else report(line, "[" + section + "] 字段表未收录 " + key + "，请核对拼写和版本");
    }
    if (section === "Service" && /^(State|Cache|Runtime|Logs|Configuration)Directory$/.test(key) &&
        split(value).some((path) => path.startsWith("/") || path.split(/[/:]/).includes(".."))) {
      report(line, key + " 请填写相对目录名，例如 myapp，不能以 / 开头或包含 .. 路径段");
    }
    if (section === "Install" && key === "Also") report(line, "Quadlet 的安装步骤不处理 Also");
    if (section === "Service" && ["User", "Group", "DynamicUser"].includes(key) && value) {
      report(line, "Quadlet 不支持通过 [Service] " + key + " 切换为无根运行，请区分宿主机服务与容器内用户");
    }
  }
  const rows = (key, section = group) => active.get(section + "." + key) ?? [];
  const values = (key, section) => rows(key, section).map((e) => e.value);
  const last = (key, section) => rows(key, section).at(-1)?.value;
  const links = [];
  for (const key of [...PULLS, "PartOf", "After", "Before"]) {
    for (const { value, line } of rows(key, "Unit")) {
      for (const target of split(value)) links.push({ target, directives: [key], line });
    }
  }
  const unit = {
    file, links, service: serviceName(file, last("ServiceName")),
    conflicts: values("Conflicts", "Unit").flatMap(split),
    networks: values("Network").map((v) => v.split(":")[0]),
    ports: values("PublishPort"), pod: last("Pod"), container_name: last("ContainerName"),
    resource_name: last(nameKeys[kind(file)]),
  };
  const at = (key) => rows(key).at(-1)?.line ?? sectionsAt.get(group) ?? 0;
  const ordered = new Set();
  for (const link of links) {
    if (link.target === file || link.target === unit.service) report(link.line, "单元引用了自身");
    if (["After", "Before"].includes(link.directives[0])) ordered.add(resolve(index, link.target)?.file ?? link.target);
  }
  for (const name of [unit.file, unit.service]) {
    for (const {unit: other, link} of index.incoming.get(name) ?? []) {
      if (other.file !== file && link.directives.some((d) => d === "After" || d === "Before")) ordered.add(other.file);
    }
  }
  for (const link of links) link.ordered = ordered.has(resolve(index, link.target)?.file ?? link.target);
  conflicts(unit, index, (key, message, i, target) => {
    const line = target ? links.find((l) => l.target === target && l.directives.includes(key))?.line : rows(key)[i]?.line;
    report(line ?? at(key), message);
  });
  const cycle = orderCycle(unit, index);
  if (cycle) report(cycle.line ?? sectionsAt.get("Unit") ?? 0, "启动顺序成环，每项都在等待下一项：" + cycle.path.join(" → "));
  if (group === "Container") {
    if (last("Group") && !last("User")) report(at("Group"), "设置 Group 时还需设置 User");
    if (last("ReloadCmd") && last("ReloadSignal")) report(at("ReloadSignal"), "ReloadCmd 与 ReloadSignal 只能选择一项");
    if (unit.pod && !unit.pod.endsWith(".pod")) report(at("Pod"), "Pod 应引用 .pod 文件");
  }
  if (group === "Network" && last("IPRange") && !last("Subnet")) report(at("IPRange"), "IPRange 需要对应的 Subnet");
  if (group === "Volume" && last("Driver") === "image" && !last("Image")) report(at("Driver"), "image 驱动需要设置 Image");
  if (group === "Build" && last("File") && !/^(\/|%|https?:)/.test(last("File")) &&
    !last("SetWorkingDirectory") && !last("WorkingDirectory", "Service")) report(at("File"), "相对路径需要设置构建工作目录");
  if (group === "Kube" && values("Yaml").length > 1 && last("SetWorkingDirectory") === "yaml") {
    report(at("SetWorkingDirectory"), "多份 Yaml 不能使用 yaml 作为工作目录基准，可改为 unit");
  }
  const mounts = new Map();
  for (const key of ["Pod", "Network", "Volume", "Image", "Mount", "Tmpfs"]) {
    for (const { line, value } of rows(key)) {
      const parts = value.split(":");
      const volume = key === "Volume" && mount(value);
      const target = volume?.dest || (key === "Tmpfs" ? parts[0] :
        key === "Mount" && value.match(/(?:^|,)(?:target|dst|destination)=([^,]+)/)?.[1]);
      if (target) {
        const path = target.replace(/\/+$/, "") || "/";
        if (mounts.has(path)) report(line, "挂载目标 " + path + " 与第 " + (mounts.get(path) + 1) + " 行重复");
        mounts.set(path, line);
      }
      const ref = key === "Volume" ? volume?.source : key === "Network" ? parts[0] : value;
      if (!literal(ref) || ref.includes("/")) continue;
      if (group === "Build" && key === "Volume" && ref.endsWith(".volume")) {
        report(line, "构建挂载需要宿主机目录，不能使用命名卷");
        continue;
      }
      const suffixes = { Pod: ["pod"], Network: ["network", "container"], Volume: ["volume"], Image: ["image", "build"] };
      if (key === "Image" && !["Container", "Volume"].includes(group)) continue;
      if (!suffixes[key]?.some((suffix) => ref.endsWith("." + suffix))) continue;
      if (ref === file) report(line, "资源引用了自身");
      else if (!index.files.has(ref)) report(line, "当前目录未找到 " + ref + "，请核对引用或其他搜索目录");
    }
  }
  return { service: unit.service, summary: summarize(group, unit, values, last) };
}
