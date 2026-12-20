import assert from "node:assert/strict";
import { test } from "node:test";
import { explain } from "../static/analysis.js";
import { catalog, moveSetting, searchCatalog } from "../static/catalog.js";
import { complete, inspect } from "../static/quadlet.js";
import { fields, manual, meaning, placements } from "../static/reference.js";
import { systemd } from "../static/systemd.js";

const file = "app.container";
const base = "[Container]\nImage=demo\n";

test("the five systemd manuals feed completion, descriptions, examples and section lookup", () => {
  const counts = {};
  for (const [key, entry] of systemd) {
    const { section, page, anchor } = entry;
    counts[page] = (counts[page] ?? 0) + 1;
    assert.ok(fields.get(section).includes(key), key);
    assert.ok(meaning(section, key), key);
    assert.ok(catalog.find((item) => item.section === section && item.key === key)?.example, key);
    assert.ok(placements("Container", key).some((p) => p.section === section && p.key === key), key);
    assert.ok(manual(section, key).endsWith("systemd." + page + ".html#" + encodeURI(anchor)), key);
  }
  assert.deepEqual(counts, { unit: 125, service: 45, exec: 163, kill: 7, "resource-control": 63 });
  assert.equal(fields.get("Install").length, 6);
  assert.equal(fields.get("Service").length, 278);
  assert.equal(fields.get("Unit").length, 119);
});

test("StateDirectory is a host service option with a separate container mount", () => {
  const text = base + "[Service]\nStateDirectory=media\nStateDirectoryMode=0750\n";
  const result = inspect(text, file);
  assert.deepEqual(result.issues, []);
  const detail = explain(result.entries.find((e) => e.key === "StateDirectory"));
  assert.match(detail, /\/var\/lib\/media/);
  assert.match(detail, /\$XDG_STATE_HOME\/media/);
  assert.match(detail, /Volume=%S\/media:\/data/);
  assert.match(manual("Service", "StateDirectory"), /systemd\.exec\.html#RuntimeDirectory=/);
  assert.equal(searchCatalog({file, scope: "current", query: "状态目录"})[0].key, "StateDirectory");
  for (const path of ["/var/lib/app", "../app", "ok data/../app"]) {
    assert.ok(inspect(base + "[Service]\nStateDirectory=" + path, file).issues.some((i) => i.message.includes("相对目录")));
  }
  assert.deepEqual(inspect(base + "[Service]\nStateDirectory=a b::ro", file).issues, []);
});

test("cross-section completion and diagnostics give the same destination", () => {
  const prefix = base + "StateD";
  const match = complete(prefix, prefix.length, file, []);
  assert.equal(match.options[0], "StateDirectory=");
  const misplaced = base + "StateDirectory=media\n";
  const issue = inspect(misplaced, file).issues[0];
  assert.match(issue.message, /\[Service\]/);
  assert.deepEqual(issue.misplaced.places[0], match.places[0]);
  assert.doesNotMatch(explain(issue.misplaced), /未收录/);
  const result = moveSetting(misplaced, file, issue.misplaced, match.places[0]);
  assert.equal(result.text, base + "\n[Service]\nStateDirectory=media\n");
  assert.deepEqual(inspect(result.text, file).issues, []);
});

test("relocation preserves continuation comments and never overwrites a destination value", () => {
  const block = "  StateDirectory = a \\\n# keep\n  b";
  const text = base + block + "\n[Service]\nRestart=always\n[Install]\nWantedBy=default.target\n";
  const entry = inspect(text, file).issues[0].misplaced;
  const moved = moveSetting(text, file, entry, entry.places[0]);
  assert.equal(moved.text, text.replace(block + "\n", "").replace("Restart=always", "Restart=always\n" + block));
  const conflict = base + "Restart=always\n[Service]\nRestart=on-failure";
  const source = inspect(conflict, file).issues[0].misplaced;
  const blocked = moveSetting(conflict, file, source, source.places[0]);
  assert.match(blocked.error, /第 5 行/);
  assert.equal(blocked.text, undefined);
});

test("ambiguous settings offer applicable sections without silently choosing one", () => {
  const text = base + "[Unit]\nEnvironment=TZ=UTC";
  const entry = inspect(text, file).issues[0].misplaced;
  assert.deepEqual(entry.places.map((p) => p.section), ["Container", "Service"]);
  for (const target of entry.places) {
    const result = inspect(moveSetting(text, file, entry, target).text, file);
    const env = result.entries.find((e) => e.key === "Environment");
    assert.equal(env.section, target.section);
    assert.match(explain(env), /宿主机/);
    assert.match(explain(env), /容器/);
  }
  const wrongCase = base + "[Service]\nstatedirectory=data";
  const source = inspect(wrongCase, file).issues[0].misplaced;
  assert.equal(moveSetting(wrongCase, file, source, source.places[0]).text, wrongCase.replace("statedirectory", "StateDirectory"));
  assert.deepEqual(placements("Network", "Environment").map((p) => p.section), ["Service"]);
  assert.match(inspect(base + "[Install]\nAlso=app.service", file).issues[0].message, /不处理/);
});
