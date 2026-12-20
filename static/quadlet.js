import { systemd } from "./systemd.js";
import { fields } from "./reference.js";
import { analyzeDraft, directoryIndex, PULLS } from "./analysis.js";

export const TYPES = {
  Container: "Image=",
  Network: "Driver=bridge",
  Volume: "Driver=local",
  Pod: "",
  Kube: "Yaml=",
  Image: "Image=",
  Build: "ImageTag=\nSetWorkingDirectory=unit",
  Artifact: "Artifact=",
};

const LINKS = [...PULLS, "After", "Before", "PartOf", "Conflicts", "Requisite", "Upholds",
  "OnFailure", "OnSuccess", "PropagatesReloadTo", "ReloadPropagatedFrom", "PropagatesStopTo", "StopPropagatedFrom", "JoinsNamespaceOf"];
const VALUES = {
  RuntimeDirectoryPreserve: "no restart yes",
  RestartMode: "normal direct debug",
  NotifyAccess: "none main exec all",
  ExitType: "main cgroup",
  ProtectHome: "true read-only tmpfs false",
  DevicePolicy: "auto closed strict",
  CollectMode: "inactive inactive-or-failed",
  CPUSetPartition: "member root isolated",
  StandardOutput: "journal inherit null tty",
  StandardError: "inherit journal null tty",
  Restart: "no on-failure always on-abnormal on-abort on-success on-watchdog",
  AutoUpdate: "registry local",
  WantedBy: "multi-user.target default.target",
  RequiredBy: "multi-user.target default.target",
  Network: "bridge host none pasta slirp4netns",
  Pull: "always missing never newer",
  Policy: "always missing never newer",
  SetMountsDependency: "Requires Wants None",
  IPAMDriver: "host-local dhcp none",
  ExitPolicy: "stop continue",
  HealthOnFailure: "none kill stop restart",
  Notify: "true false healthy",
  ImageVolume: "anonymous tmpfs ignore",
  CgroupsMode: "split enabled disabled no-conmon",
  StopSignal: "SIGTERM SIGINT SIGQUIT",
  HealthLogDestination: "local events_logger",
  Type: "notify oneshot simple exec forking",
  UserNS: "keep-id auto host nomap",
  ProtectSystem: "true false full strict",
  OOMPolicy: "continue stop kill",
  KillMode: "control-group mixed process none",
  LogDriver: "journald k8s-file none passthrough",
  SetWorkingDirectory: "unit file",
  ExitCodePropagation: "all any none",
};
const BOOL = new Set("ReadOnly StartWithPod NoNewPrivileges SecurityLabelDisable TLSVerify Internal DisableDNS IPv6 Copy KubeDownForce DefaultDependencies EnvironmentHost NetworkDeleteOnStop AllTags Quiet RunInit ForceRM ReadOnlyTmpfs HttpProxy".split(" "));
const SINGLE = new Set("Image Rootfs ContainerName Pod PodName VolumeName NetworkName ServiceName Artifact Restart RestartSec Description".split(" "));
const words = (text) => text.trim().split(/\s+/).filter(Boolean);
export const groupOf = (file) => Object.keys(TYPES).find((name) => file.endsWith("." + name.toLowerCase()));

export const sectionsFor = (file) => ["Unit", groupOf(file), "Quadlet", "Service", "Install"];

export function template(file) {
  const group = groupOf(file);
  const name = file.slice(0, file.lastIndexOf("."));
  const config = TYPES[group];
  return "[Unit]\nDescription=" + name + "\n\n[" + group + "]\n" + (config ? config + "\n" : "");
}

export function inspect(text, file, index = directoryIndex([])) {
  const group = groupOf(file);
  const lines = text.split("\n");
  const issues = [];
  const seen = new Map();
  const entries = [];
  let start = 0;
  const targets = new Set();
  const sections = new Map();
  let section = "";
  let continued = "";
  const report = (line, message, error = false, misplaced) => {
    if (issues.length < 50) issues.push({ line, message, error, misplaced });
  };
  for (const [i, line] of lines.entries()) {
    let trimmed = line.trim();
    if (/^[#;]/.test(trimmed)) continue;
    if (!continued) start = i;
    if (continued) trimmed = (continued + trimmed).trimEnd();
    if (trimmed.endsWith("\\")) {
      continued = trimmed.slice(0, -1) + " ";
      if (i === lines.length - 1) report(i, "请检查末尾的续行符");
      else continue;
    }
    continued = "";
    if (!trimmed) continue;
    const header = trimmed.match(/^\[([^\[\]]+)\]$/);
    if (header) {
      section = header[1];
      sections.set(section, i);
      entries.push({section, line: i, end: i});
      if (Object.hasOwn(TYPES, section) && section !== group) report(i, "此文件应使用 [" + group + "] 段");
      continue;
    }
    const entry = trimmed.match(/^([^\s=\[\]]+)\s*=\s*(.*)$/);
    if (!entry) {
      report(i, "需要 [段名] 或 键=值", true);
      continue;
    }
    if (!section) report(i, "配置项必须写在段内", true);
    const [, key, value] = entry;
    entries.push({ section, key, value, line: start, end: i });
    const id = section + "." + key;
    const previous = seen.get(id);
    if (previous && SINGLE.has(key) && previous.value && value) {
      report(i, key + " 覆盖了第 " + (previous.line + 1) + " 行的设置");
    }
    seen.set(id, { line: i, value });
    if (section === "Unit" && LINKS.includes(key)) {
      for (const target of words(value)) {
        const token = key + "=" + target;
        if (targets.has(token)) report(i, "重复依赖 " + token);
        if ((key === "Before" && targets.has("After=" + target)) ||
            (key === "After" && targets.has("Before=" + target))) report(i, "与 " + target + " 的启动顺序冲突");
        targets.add(token);
      }
    }
    if (key === "ServiceName" && value.endsWith(".service")) report(i, "ServiceName 无需 .service 后缀");
  }
  const has = (key) => seen.get(group + "." + key)?.value;
  const required = { Image: "Image", Kube: "Yaml", Build: "ImageTag", Artifact: "Artifact" }[group];
  const at = (key) => seen.get(group + "." + key)?.line ?? sections.get(group);
  if (!sections.has(group)) report(0, "缺少 [" + group + "] 段", true);
  else if (required && !has(required)) report(at(required), "请填写 " + required, true);
  else if (group === "Container") {
    if (!has("Image") && !has("Rootfs")) report(at("Image"), "请设置 Image 或 Rootfs", true);
    if (has("Image") && has("Rootfs")) report(at("Rootfs"), "Image 与 Rootfs 不能同时设置", true);
  } else if (group === "Build" && !has("File") && !has("SetWorkingDirectory") && !seen.get("Service.WorkingDirectory")?.value) {
    report(at("File"), "缺少构建目录或 File", true);
  }
  const result = analyzeDraft(file, group, entries, sections, index, report);
  return { lines, issues, entries, ...result };
}

export function values(section, key, units, file) {
  if (section === "Unit" && LINKS.includes(key)) {
    return [...units.filter((u) => u.file !== file).map((u) => u.service),
      "network-online.target", "local-fs.target", "remote-fs.target"];
  }
  const refs = (suffix) => units.filter((u) => u.file !== file && u.file.endsWith(suffix)).map((u) => u.file);
  if (key === "Pod") return refs(".pod");
  if (key === "Volume" && section !== "Build") return refs(".volume").map((v) => v + ":");
  if (key === "Network") return [...new Set([...refs(".network"), ...units.flatMap((u) => u.networks), ...words(VALUES.Network)])];
  if (key === "Image" && section === "Container") return [...refs(".image"), ...refs(".build")];
  if (section === "Volume" && key === "Type") return ["none", "tmpfs", "nfs", "nfs4"];
  if (key === "Driver") return section === "Network" ? ["bridge", "macvlan", "ipvlan"] : ["local", "image"];
  if (section === "Service" && /^(State|Cache|Runtime|Logs|Configuration)DirectoryMode$/.test(key)) return ["0750", "0700", "0755"];
  if (section === "Service" && /^(State|Cache|Runtime|Logs|Configuration)Directory$/.test(key)) return [file?.slice(0, file.lastIndexOf(".")), "%N"].filter(Boolean);
  if (BOOL.has(key)) return ["true", "false"];
  const option = systemd.get(key);
  if (option?.section === section && ["yes", "no"].includes(option.example)) return ["yes", "no"];
  if (key === "SetWorkingDirectory" && section === "Kube") return ["yaml", "unit"];
  return Object.hasOwn(VALUES, key) ? words(VALUES[key]) : [];
}

export function complete(text, cursor, file, units, explicit = false) {
  const start = cursor ? text.lastIndexOf("\n", cursor - 1) + 1 : 0;
  const end = text.indexOf("\n", cursor);
  const line = text.slice(start, end < 0 ? undefined : end);
  const before = text.slice(start, cursor);
  const head = before.trimStart();
  if ((!head && !explicit) || /^\s*[;#]/.test(line)) return null;
  if (!head && line.trim()) return null;
  const section = text.slice(0, start).match(/^[ \t]*\[([^\]\n]+)\][ \t]*$/gm)?.at(-1)?.trim().slice(1, -1);
  const headers = sectionsFor(file).map((s) => "[" + s + "]");
  let from = cursor - head.length;
  let to = start + line.trimEnd().length;
  let candidates;
  const eq = line.indexOf("=");
  if (head.startsWith("[") || !section && eq < 0) {
    candidates = headers;
  } else if (eq < 0 || cursor <= start + eq) {
    const suffix = eq < 0 ? "=" : "";
    candidates = (fields.get(section) ?? []).map((key) => key + suffix);
    if (!head && eq < 0) candidates.push(...headers);
    if (eq >= 0) to = start + line.slice(0, eq).trimEnd().length;
  } else {
    const key = line.slice(0, eq).trim();
    if (!fields.get(section)?.includes(key)) return null;
    from = cursor;
    while (from > start + eq + 1 && !/\s/.test(text[from - 1])) from--;
    to = cursor + text.slice(cursor, start + line.length).match(/^[^\s:,]*/)[0].length;
    const taken = new Set(words(line.slice(eq + 1, from - start) + " " + text.slice(to, start + line.length)));
    if (from === cursor && to > cursor) return null;
    candidates = values(section, key, units, file).filter((v) => !taken.has(v));
    if (key === "Volume" && text[to] === ":") candidates = candidates.map((v) => v.slice(0, -1));
  }
  const prefix = text.slice(from, cursor).toLowerCase();
  const token = text.slice(from, to);
  const options = [...new Set(candidates)].filter((s) =>
    s.toLowerCase().startsWith(prefix) && s !== token,
  ).slice(0, 10);
  if (options.length) return { from, to: Math.max(to, cursor), options };
  if (section && !fields.get(section)?.includes(token) && /^[a-z]{3,}$/i.test(prefix) && (eq < 0 || cursor <= start + eq)) {
    const places = sectionsFor(file).filter((s) => s !== section).flatMap((section) =>
      fields.get(section).filter((key) => key.toLowerCase().startsWith(prefix)).map((key) => ({ section, key })),
    ).slice(0, 10);
    if (places.length) return {
      from, to, places, options: places.map((p) => p.key + (eq < 0 ? "=" : "")),
    };
  }
  return null;
}
