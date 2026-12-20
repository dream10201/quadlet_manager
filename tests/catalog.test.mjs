import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog, planInsertion, searchCatalog } from "../static/catalog.js";
import { fields } from "../static/reference.js";
import { inspect, sectionsFor, TYPES, values } from "../static/quadlet.js";

const file = "app.container";
const item = (id) => catalog.find((entry) => entry.id === id);
function edit(text, id, value) {
  const option = item(id);
  const plan = planInsertion(text, file, inspect(text, file).entries, option, value ?? option.example);
  if (plan.at == null) return plan;
  return text.slice(0, plan.at) + plan.insert + text.slice(plan.at);
}

test("every catalog example can be inserted and re-parsed in its own section", () => {
  assert.equal(catalog.length, [...fields.values()].flat().length);
  assert.equal(new Set(catalog.map((entry) => entry.id)).size, catalog.length);
  for (const option of catalog) {
    const { section, key, example, description, id } = option;
    const name = Object.hasOwn(TYPES, section) ? "test." + section.toLowerCase() : file;
    assert.ok(example && description && option.category, id);
    const plan = planInsertion("", name, [], option, example);
    assert.ok(!plan.error, id);
    const result = inspect(plan.insert, name);
    const entry = result.entries.find((row) => row.key === key && row.section === section);
    assert.equal(entry?.value, example, id);
    assert.equal(plan.insert.slice(plan.select, plan.select + example.length), example, id);
    assert.equal(entry.line, plan.line);
  }
});

test("search accepts everyday terms, directive names and section-specific examples", () => {
  const find = (query, opts) => searchCatalog({ file, scope: "current", query, ...opts });
  assert.equal(find("开机自启")[0].key, "WantedBy");
  assert.equal(find("映射端口")[0].key, "PublishPort");
  assert.equal(find("端口映射")[0].key, "PublishPort");
  assert.equal(find("环境变量")[0].id, "Container.Environment");
  assert.equal(find("publish_port=")[0].key, "PublishPort");
  assert.equal(find("[Service] Restart")[0].section, "Service");
  assert.equal(find("127.0.0.1:8080")[0].key, "PublishPort");
  assert.equal(find("Driver", {scope:"Volume"})[0].example, "local");
  assert.equal(find("Driver", {scope:"Network"})[0].example, "bridge");
  assert.ok(find("", {category:"存储与挂载"}).every((row) => row.category === "存储与挂载"));
  for (const type of Object.keys(TYPES)) {
    const file = "app." + type.toLowerCase();
    const results = find("", { file });
    assert.deepEqual(new Set(results.map((r) => r.section)), new Set(sectionsFor(file)));
  }
  assert.equal(find("not-a-directive-xyz").length, 0);
});

test("inserts before the next section and keeps comments, continuation lines and the final newline", () => {
  const text = "# Header\n[Container]\nImage=app\nExec=hello \\\n  world\n\n# Service\n[Service]\nRestart=always\n";
  assert.equal(edit(text, "Container.PublishPort", "8090:80"), text.replace("  world", "  world\nPublishPort=8090:80"));
  assert.equal(edit(text, "Unit.Description", "My app"), text.replace("[Container]", "[Unit]\nDescription=My app\n\n[Container]"));
  assert.equal(edit(text, "Quadlet.DefaultDependencies", "false"),
    text.replace("# Service", "[Quadlet]\nDefaultDependencies=false\n\n# Service"));
  assert.equal(edit("\uFEFF[Container]\nImage=x", "Unit.Description", "app"),
    "\uFEFF[Unit]\nDescription=app\n\n[Container]\nImage=x");
  assert.equal(edit(text, "Install.WantedBy"), text + "\n[Install]\nWantedBy=multi-user.target\n");
  assert.equal(edit("[Container]\nImage=x", "Container.User", "1000"), "[Container]\nImage=x\nUser=1000");
  assert.equal(edit("[Container]\nImage=x\n[Container]\n# note", "Container.User", "1000"),
    "[Container]\nImage=x\n[Container]\nUser=1000\n# note");
});

test("locates existing values, fills empty single entries and preserves list resets", () => {
  const source = "[Container]\nImage=original\nVolume=one:/data\n";
  assert.deepEqual(edit(source, "Container.Image", "other"), { locate: 1 });
  assert.deepEqual(edit(source, "Container.Volume", "one:/data"), { locate: 2 });
  assert.equal(edit(source, "Container.Volume", "two:/app"), source + "Volume=two:/app\n");
  assert.equal(edit(source + "Volume=\n", "Container.Volume", "one:/data"), source + "Volume=\nVolume=one:/data\n");
  assert.equal(edit("[Container]\n  Image =  \n", "Container.Image", "base"), "[Container]\n  Image =  base\n");
  assert.deepEqual(edit("[Unit]\nAfter=cache.service db.service", "Unit.After", "db.service"), { locate: 1 });
  assert.deepEqual(edit("[Container]\nEnvironment=TZ=UTC", "Service.Environment", "TZ=UTC"),
    "[Container]\nEnvironment=TZ=UTC\n\n[Service]\nEnvironment=TZ=UTC");
});

test("does not insert unrelated sections or multiline values", () => {
  assert.ok(edit("[Container]", "Network.Driver").error);
  for (const value of ["", "   ", "x\n[Unit]", "x\r", "x\0", "x\\"]) {
    assert.ok(edit("[Container]", "Container.Image", value).error);
  }
  assert.ok(edit("[Container]\nExec=test \\", "Container.Image").error);
  assert.deepEqual(values("Network", "Driver", [], file), ["bridge", "macvlan", "ipvlan"]);
  const networks = values("Container", "Network", [{file:"app.network",networks:["app.network"]}], file);
  assert.equal(networks.filter((v) => v === "app.network").length, 1);
});
