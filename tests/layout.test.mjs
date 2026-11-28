import assert from "node:assert/strict";
import { test } from "node:test";

import { NODE, arrange, mergeEdges } from "../static/layout.js";

function unit(name, batch, links = {}) {
  return {
    file: `${name}.container`,
    batch,
    links: Object.entries(links).map(([target, directives]) => ({
      target: `${target}.service`,
      unit: `${target}.container`,
      directives: directives.split(" "),
      ordered: /After|Before/.test(directives),
    })),
  };
}

const UNITS = [
  unit("db", 0),
  unit("cache", 0),
  unit("app", 1, { db: "Requires After", cache: "Wants After" }),
  unit("web", 2, { app: "Requires After", db: "After" }),
  unit("early", 0, { web: "Before" }),
  unit("sidecar", 0, { db: "PartOf" }),
  unit("lonely", 0),
];

const node = (layout, name) => layout.nodes.find((n) => n.unit.file === `${name}.container`);
const edge = (layout, a, b) =>
  layout.edges.find((e) => e.a === `${a}.container` && e.b === `${b}.container`);

test("mergeEdges combines both directions of a pair", () => {
  const [merged] = mergeEdges([
    unit("a", 0, { b: "Wants" }),
    unit("b", 1, { a: "Requires After" }),
  ]);
  assert.deepEqual([merged.a, merged.b], ["a.container", "b.container"]);
  assert.equal(merged.kind, "strong");
  assert.equal(merged.ordered, true);
  assert.deepEqual([...merged.heads].sort(), ["a.container", "b.container"]);
  assert.equal(merged.labels.length, 2);
});

test("a pure Before points the arrow at the unit that declares it", () => {
  const [merged] = mergeEdges([unit("a", 0, { b: "Before" }), unit("b", 1)]);
  assert.equal(merged.kind, "order");
  assert.deepEqual([...merged.heads], ["a.container"]);
});

test("columns follow batches and unlinked units stay out of the graph", () => {
  const layout = arrange(UNITS);
  assert.deepEqual(layout.columns.map((column) => column.batch), [0, 1, 2]);
  assert.deepEqual(layout.standalone.map((u) => u.file), ["lonely.container"]);
  assert.equal(node(layout, "db").x, layout.columns[0].x);
  assert.equal(node(layout, "app").x, layout.columns[1].x);
  assert.equal(node(layout, "web").x, layout.columns[2].x);
  assert.ok(layout.columns[1].x >= layout.columns[0].x + NODE.width);
});

test("nodes of a column never overlap and fit the canvas", () => {
  const layout = arrange(UNITS);
  for (const column of layout.columns) {
    const ys = layout.nodes
      .filter((n) => n.x === column.x)
      .map((n) => n.y)
      .sort((p, q) => p - q);
    ys.slice(1).forEach((y, i) => assert.ok(y - ys[i] >= NODE.height, `${ys[i]} / ${y}`));
  }
  for (const n of layout.nodes) {
    assert.ok(n.y >= 0 && n.y + NODE.height <= layout.height);
    assert.ok(n.x >= 0 && n.x + NODE.width <= layout.width);
  }
  assert.equal(Math.min(...layout.nodes.map((n) => n.y)), 0);
});

test("an edge spanning several columns runs between the nodes it passes", () => {
  const layout = arrange(UNITS);
  const long = edge(layout, "db", "web");
  assert.deepEqual([long.from, long.to], ["db.container", "web.container"]);
  const lane = long.path.match(/,([\d.-]+) H([\d.-]+)/);
  assert.ok(lane, long.path);
  const [laneY, laneEnd] = lane.slice(1).map(Number);
  assert.equal(laneEnd, layout.columns[1].x + NODE.width);
  for (const n of layout.nodes.filter((n) => n.x === layout.columns[1].x)) {
    assert.ok(laneY < n.y || laneY > n.y + NODE.height, `lane ${laneY} crosses ${n.unit.file}`);
  }
  assert.doesNotMatch(edge(layout, "app", "db").path, /H/);
});

test("units of one column are joined on its right-hand side", () => {
  const layout = arrange(UNITS);
  const side = edge(layout, "db", "sidecar");
  const start = node(layout, "db").x + NODE.width;
  assert.ok(side.path.startsWith(`M${start},`));
  assert.ok(side.path.endsWith(` ${start},${node(layout, "sidecar").y + NODE.height / 2}`));
});

test("units behind an ordering cycle take the last column", () => {
  const layout = arrange([
    unit("a", null, { b: "After" }),
    unit("b", null, { a: "After" }),
    unit("c", 0, { a: "Before" }),
  ]);
  assert.deepEqual(layout.columns.map((column) => column.batch), [0, null]);
  assert.equal(node(layout, "a").x, layout.columns[1].x);
});

test("an empty graph has no nodes or edges", () => {
  const layout = arrange([unit("lonely", 0)]);
  assert.deepEqual([layout.nodes, layout.edges, layout.columns], [[], [], []]);
  assert.equal(layout.height, 0);
});
