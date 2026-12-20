import assert from "node:assert/strict";
import { test } from "node:test";
import { complete, inspect, template, TYPES } from "../static/quadlet.js";

const file = "api.container";
const units = [file, "store.container", "data.volume", "lan.network", "base.image", "custom.build", "group.pod"]
  .map((name) => ({ file: name, service: name.replace(".container", ".service"), networks: [] }));
units[1].service = "db.service";

function at(text, explicit = false) {
  return complete(text.replace("|", ""), text.indexOf("|"), file, units, explicit);
}

function apply(text) {
  const { from, to, options } = at(text);
  const clean = text.replace("|", "");
  return clean.slice(0, from) + options[0] + clean.slice(to);
}

test("each template opens in its own Quadlet section", () => {
  for (const group of Object.keys(TYPES)) {
    const name = "test." + group.toLowerCase();
    const text = template(name);
    assert.ok(text.includes("[" + group + "]"));
    assert.deepEqual(inspect(text.replace("=\n", "=demo\n"), name).issues, []);
  }
});

test("completion follows sections and preserves the value and indentation", () => {
  assert.equal(apply("[Cont|"), "[Container]");
  assert.equal(apply("[Container]\n   pub| = 8080:80"), "[Container]\n   PublishPort = 8080:80");
  assert.equal(apply("[Service]\nRestart=on-f|"), "[Service]\nRestart=on-failure");
  assert.deepEqual(at("[Service]\nIma|").places[0], { section: "Container", key: "Image" });
  assert.equal(at("[Container]\n# Im|"), null);
  assert.equal(at("[Unit]\n|After=db.service", true), null);
  assert.equal(at("[Unit]\nAfter=|db.service", true), null);
  assert.equal(at("[Container]\nEnvironment=SECRET=|", true), null);
  assert.ok(at("[Container]\n|", true).options.includes("Volume="));
});

test("local references use service overrides and preserve adjacent tokens", () => {
  const choices = at("[Unit]\nAfter=|").options;
  assert.ok(choices.includes("db.service"));
  assert.ok(!choices.includes("api.service"));
  assert.equal(apply("[Unit]\nAfter=a.service db| b.service"), "[Unit]\nAfter=a.service db.service b.service");
  assert.equal(at("[Unit]\nAfter=db.service db|"), null);
  assert.equal(apply("[Container]\nVolume=da|:/data:ro"), "[Container]\nVolume=data.volume:/data:ro");
  assert.equal(apply("[Container]\nNetwork=la|:ip=10.0.0.1"), "[Container]\nNetwork=lan.network:ip=10.0.0.1");
  assert.equal(apply("[Container]\nPod=gr|"), "[Container]\nPod=group.pod");
  assert.deepEqual(at("[Container]\nImage=|").options, ["base.image", "custom.build"]);
});

test("checks distinguish missing values and invalid syntax from advice", () => {
  const check = (text) => inspect(text, file).issues;
  const invalid = check("[Container]\nImage=\nbad");
  assert.deepEqual(invalid.map((issue) => issue.line).sort(), [1, 2]);
  assert.ok(invalid.every((issue) => issue.error));
  assert.deepEqual(check("[Container]\nRootfs=/srv/app\nVolume=a\nVolume=b"), []);
  assert.ok(check("[Container]\nRootfs=/srv/app\nImage=demo")[0].error);
  const warnings = check("[Unit]\nAfter=db.service \\\n# comment\n db.service\nBefore=db.service\nWants=api.service\n[Container]\nImage=x\nImage=y");
  assert.equal(warnings.length, 4);
  assert.ok(warnings.every((issue) => !issue.error));
});
