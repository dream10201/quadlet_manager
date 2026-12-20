// Layered layout of the dependency graph: columns are startup batches.

export const NODE = { width: 208, height: 40 };
const GAP = { column: 112, row: 14 };
// Height of the slot an edge takes when it crosses a column between two nodes.
const LANE = 10;

const STRENGTH = [
  ["strong", ["BindsTo", "Requires"]],
  ["weak", ["Wants"]],
  ["part", ["PartOf"]],
  ["order", ["After", "Before"]],
];

const stem = (file) => file.replace(/\.container$/, "");

export function strength(directives) {
  return STRENGTH.find(([, members]) => members.some((d) => directives.includes(d)))[0];
}

// One edge per pair of units, combining what either side declares about the other.
export function mergeEdges(units) {
  const edges = new Map();
  for (const unit of units) {
    for (const link of unit.links) {
      if (!link.unit) continue;
      const [a, b] = unit.file < link.unit ? [unit.file, link.unit] : [link.unit, unit.file];
      const key = `${a}\n${b}`;
      if (!edges.has(key)) {
        edges.set(key, { a, b, directives: [], ordered: false, heads: new Set(), labels: [] });
      }
      const edge = edges.get(key);
      edge.directives.push(...link.directives);
      edge.ordered ||= link.ordered;
      // The arrow points at the unit that is depended on; a pure Before= names the dependent instead.
      edge.heads.add(link.directives.every((d) => d === "Before") ? unit.file : link.unit);
      edge.labels.push(`${stem(unit.file)} → ${stem(link.unit)}：${link.directives.join(" ")}`);
    }
  }
  return [...edges.values()].map((edge) => ({ ...edge, kind: strength(edge.directives) }));
}

// Least-squares positions that keep the given order and stay at least `offsets` apart.
function spread(wanted, offsets) {
  const blocks = [];
  wanted.forEach((want, i) => {
    blocks.push({ sum: want - offsets[i], count: 1 });
    while (blocks.length > 1) {
      const previous = blocks.at(-2);
      const last = blocks.at(-1);
      if (previous.sum / previous.count <= last.sum / last.count) break;
      previous.sum += last.sum;
      previous.count += last.count;
      blocks.pop();
    }
  });
  return blocks
    .flatMap((block) => Array(block.count).fill(block.sum / block.count))
    .map((base, i) => base + offsets[i]);
}

export function arrange(units) {
  const edges = mergeEdges(units);
  const linked = new Set(edges.flatMap((edge) => [edge.a, edge.b]));
  const placed = units.filter((unit) => linked.has(unit.file));
  const batches = [...new Set(placed.map((unit) => unit.batch))].sort(
    (x, y) => (x ?? Infinity) - (y ?? Infinity),
  );

  // Columns hold unit files and the lanes that carry longer edges across them.
  const columns = batches.map(() => []);
  const columnOf = new Map();
  const height = new Map();
  const neighbours = new Map();
  const add = (id, column, size) => {
    columns[column].push(id);
    columnOf.set(id, column);
    height.set(id, size);
    neighbours.set(id, []);
  };
  const indices = new Map(batches.map((batch, i) => [batch, i]));
  for (const unit of placed) add(unit.file, indices.get(unit.batch), NODE.height);

  const chains = edges.map((edge, i) => {
    const [from, to] = columnOf.get(edge.a) <= columnOf.get(edge.b) ? [edge.a, edge.b] : [edge.b, edge.a];
    const chain = [from];
    for (let column = columnOf.get(from) + 1; column < columnOf.get(to); column++) {
      chain.push(`lane ${i} ${column}`);
      add(chain.at(-1), column, LANE);
    }
    chain.push(to);
    if (columnOf.get(from) !== columnOf.get(to)) {
      for (let k = 1; k < chain.length; k++) {
        neighbours.get(chain[k - 1]).push(chain[k]);
        neighbours.get(chain[k]).push(chain[k - 1]);
      }
    }
    return chain;
  });

  // Centre offsets of a column's members when packed top to bottom.
  const pack = (ids) => {
    let centre = 0;
    return ids.map((id, i) => {
      if (i) centre += (height.get(ids[i - 1]) + height.get(id)) / 2 + GAP.row;
      return centre;
    });
  };
  const y = new Map();
  let moved;
  const place = (id, position) => {
    if (position !== y.get(id)) {
      moved = true;
      y.set(id, position);
    }
  };
  const wanted = (id) => {
    const others = neighbours.get(id);
    if (!others.length) return y.get(id);
    let sum = 0;
    for (const other of others) sum += y.get(other);
    return sum / others.length;
  };
  const settle = (ids) => {
    if (ids.length === 1) return place(ids[0], wanted(ids[0]));
    const targets = new Map(ids.map((id) => [id, wanted(id)]));
    ids.sort((p, q) => targets.get(p) - targets.get(q) || p.localeCompare(q));
    spread(ids.map((id) => targets.get(id)), pack(ids)).forEach((at, i) => place(ids[i], at));
  };
  for (const ids of columns) pack(ids).forEach((at, i) => y.set(ids[i], at));
  for (let round = 0; round < 8; round++) {
    moved = false;
    columns.forEach(settle);
    if (!moved) break;
    for (let i = columns.length - 1; i >= 0; i--) settle(columns[i]);
  }

  let top = Infinity;
  let bottom = -Infinity;
  for (const [id, at] of y) {
    const half = height.get(id) / 2;
    top = Math.min(top, at - half);
    bottom = Math.max(bottom, at + half);
  }
  const left = (id) => columnOf.get(id) * (NODE.width + GAP.column);
  const centre = (id) => y.get(id) - top;

  const route = (chain) => {
    const [first, last] = [chain[0], chain.at(-1)];
    const start = left(first) + NODE.width;
    if (columnOf.get(first) === columnOf.get(last)) {
      const bulge = Math.min(GAP.column - 32, 20 + Math.abs(centre(first) - centre(last)) / 4);
      return `M${start},${centre(first)} C${start + bulge},${centre(first)} ${start + bulge},${centre(last)} ${start},${centre(last)}`;
    }
    let path = `M${start},${centre(first)}`;
    for (let k = 1; k < chain.length; k++) {
      const [x1, y1] = [left(chain[k - 1]) + NODE.width, centre(chain[k - 1])];
      const [x2, y2] = [left(chain[k]), centre(chain[k])];
      const bend = (x2 - x1) / 2;
      path += ` C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`;
      if (k < chain.length - 1) path += ` H${x2 + NODE.width}`;
    }
    return path;
  };

  return {
    columns: batches.map((batch, i) => ({ batch, x: i * (NODE.width + GAP.column) })),
    nodes: placed.map((unit) => ({
      unit,
      x: left(unit.file),
      y: centre(unit.file) - NODE.height / 2,
    })),
    edges: edges.map((edge, i) => ({
      ...edge,
      from: chains[i][0],
      to: chains[i].at(-1),
      path: route(chains[i]),
    })),
    standalone: units.filter((unit) => !linked.has(unit.file)),
    width: Math.max(0, batches.length * (NODE.width + GAP.column) - 32),
    height: Math.max(0, bottom - top),
  };
}
