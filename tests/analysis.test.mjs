import assert from "node:assert/strict";
import { test } from "node:test";
import { conflicts, directoryIndex, explain, portMapping } from "../static/analysis.js";
import { inspect, TYPES } from "../static/quadlet.js";
import { fields, manual, meaning } from "../static/reference.js";

const unit = (name, extra = {}) => ({
  file: name + ".container", service: name + ".service", networks: [], links: [], ...extra,
});
const draft = (body, others = []) => inspect("[Container]\nImage=demo\n" + body, "app.container", directoryIndex(others));
const notes = (result) => result.issues.map((item) => item.message).join("\n");

test("every listed directive has a section-specific explanation", () => {
  for (const [section, keys] of fields) {
    assert.equal(new Set(keys).size, keys.length);
    for (const key of keys) assert.ok(meaning(section, key), section + "." + key);
    assert.match(manual(section), /^https:\/\/(docs.podman.io|www.freedesktop.org)\//);
  }
  assert.notEqual(meaning("Container", "Environment"), meaning("Service", "Environment"));
  assert.notEqual(meaning("Quadlet", "DefaultDependencies"), meaning("Unit", "DefaultDependencies"));
  assert.equal(meaning("Artifact", "Policy"), null);
  assert.ok(meaning("Quadlet", "SetMountsDependency"));
  for (const group of Object.keys(TYPES)) {
    const result = inspect("[" + group + "]\n" + TYPES[group], "example." + group.toLowerCase());
    assert.ok(result.summary.length > 5);
  }
});

test("only overlapping static host bindings of the same protocol conflict", () => {
  const other = unit("db", { ports: ["127.0.0.1:8090-8100:90-100", "[::1]:53:53/udp"] });
  for (const value of ["8090:12", "0.0.0.0:8100:20/tcp", "8080-8095:100-115", "[::]:53:53/udp"]) {
    assert.match(notes(draft("PublishPort=" + value, [other])), /db\.container/, value);
  }
  for (const value of ["127.0.0.2:8090:12", "8101:20", "8090:12/udp", "53/udp", "[::1]::53/udp", "0.0.0.0:53:53/udp", "%i:80"]) {
    assert.equal(notes(draft("PublishPort=" + value, [other])), "", value);
  }
  assert.equal(portMapping("77-80:50-54"), null);
  assert.equal(portMapping("8080:65536"), null);
  assert.equal(portMapping("10.0.0.999:80:80"), null);
  assert.match(notes(draft("PublishPort=80:80\nPublishPort=80:81")), /本文件/);
  assert.equal(notes(draft("PublishPort=80:80\nPublishPort=\nPublishPort=80:81")), "");
  assert.equal(notes(draft("PublishPort=8090:12", [unit("app", { ports: other.ports })])), "");
});

test("directory and draft detect identity collisions, host and pod constraints", () => {
  const neighbor = unit("api", { container_name: "shared", ports: ["443:443"] });
  const result = draft("ContainerName=shared\nNetwork=host\nPublishPort=443:80\nPod=group.pod", [neighbor]);
  assert.match(notes(result), /同名/);
  assert.match(notes(result), /Network=host/);
  assert.match(notes(result), /端口映射应写在 group.pod/);
  assert.match(notes(result), /未找到 group.pod/);
  assert.equal(result.issues.find((i) => i.message.includes("可能冲突")).line, 4);
  const index = directoryIndex([neighbor]);
  const found = [];
  conflicts(unit("app", { ports: ["443:80"], container_name: "shared" }), index, (key) => found.push(key));
  assert.deepEqual(found, ["ContainerName", "PublishPort"]);
  assert.match(notes(draft("ServiceName=api", [neighbor])), /ServiceName/);
});

test("checks both sides of dependencies and projects the edited ordering graph", () => {
  const db = unit("db", { conflicts: ["app.service"], links: [{ target: "cache.service", directives: ["After"] }] });
  const cache = unit("cache", { links: [{ target: "app.service", directives: ["After"] }] });
  const edited = draft("[Unit]\nRequires=db.service\nAfter=db.service", [db, cache]);
  assert.match(notes(edited), /Conflicts/);
  assert.match(notes(edited), /app\.container → db\.container → cache\.container → app\.container/);
  assert.equal(edited.issues.find((i) => i.message.includes("成环")).line, 4);
  assert.equal(notes(draft("[Unit]\nBefore=db.service", [db, cache])), "");
  const first = unit("first", { links: [{ target: "app.service", directives: ["Before"] }] });
  assert.equal(notes(draft("[Unit]\nWants=first.service", [first])), "");
  assert.match(notes(draft("[Unit]\nBefore=first.service", [first])), /成环/);
  assert.match(notes(draft("[Unit]\nWants=db.service\nConflicts=db.service")), /Conflicts/);
  assert.match(notes(draft("[Unit]\nAfter=custom.service\n[Container]\nServiceName=custom")), /自身/);
});

test("summary describes effective draft options and avoids copying sensitive settings", () => {
  const result = draft("Environment=PASSWORD=do-not-copy\nSecret=do-not-copy\nExec=do-not-copy\n" +
    "Network=stale\nNetwork=\nNetwork=bridge\nPublishPort=127.0.0.1:8080:80\n[Service]\nRestart=on-failure");
  assert.match(result.summary, /demo/);
  assert.match(result.summary, /bridge/);
  assert.match(result.summary, /8080 → 80\/tcp/);
  assert.match(result.summary, /失败或超时/);
  assert.doesNotMatch(result.summary + result.entries.map(explain).join(""), /do-not-copy|stale/);
  const image = inspect("[Image]\nImage=registry.test/app\nCreds=user:pw123\nDecryptionKey=pw123", "a.image");
  assert.doesNotMatch(image.summary + image.entries.map(explain).join(""), /pw123/);
});

test("checks local mounts, optional references, reset lists and version-dependent fields", () => {
  const result = draft("Volume=missing.volume:/srv:ro\nTmpfs=/srv\nGroup=123\nReloadCmd=test\nReloadSignal=HUP\nNewOption=x");
  for (const note of ["未找到 missing.volume", "挂载目标", "User", "ReloadCmd", "NewOption"]) assert.ok(notes(result).includes(note));
  assert.ok(result.issues.every((issue) => !issue.error));
  const continued = draft("Volume=a.volume:\\\n# comment\n /data:ro\nVolume=\nVolume=./here:/tmp");
  assert.equal(notes(continued), "");
  assert.equal(continued.entries.find((entry) => entry.key === "Volume").line, 2);
  assert.match(notes(inspect("[Network]\nIPRange=10.0.0.0/24", "lan.network")), /Subnet/);
  assert.match(notes(inspect("[Volume]\nDriver=image", "data.volume")), /Image/);
  assert.equal(notes(inspect("[Kube]\nYaml=a.yaml\nYaml=b.yaml\nSetWorkingDirectory=unit", "app.kube")), "");
  assert.match(notes(inspect("[Container]\nImage=x\nRestart=always", "app.container")), /Service/);
});
