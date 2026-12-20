import { dirty, draft, initEditor, saving } from "./editor.js";
import { TYPES } from "./quadlet.js";
import { conflicts, directoryIndex, PULLS } from "./analysis.js";
import { NODE, arrange, strength } from "./layout.js";
import { initLibrary } from "./library.js";
import { meaning } from "./reference.js";

const DIRECTIVES = ["Requires", "Wants", "After", "Before", "BindsTo", "PartOf"];
const HELP = Object.fromEntries(DIRECTIVES.map((key) => [key, meaning("Unit", key)]));
const LEGEND = [
  ["strong", "Requires / BindsTo：强依赖"],
  ["weak", "Wants：弱依赖"],
  ["part", "PartOf：跟随停止和重启"],
  ["order", "仅 After / Before：只定顺序"],
  ["strong unordered", "虚线：两个单元之间没有 After / Before"],
];
const HEADER = 30;

const state = {
  graph: null,
  etag: null,
  units: new Map(),
  error: null,
  selected: null,
  tab: "file",
  query: "",
  network: null,
  form: { directive: DIRECTIVES[0], target: null },
};

const $ = (id) => document.getElementById(id);
const stem = (file) => file.replace(/\.container$/, "");
const unitOf = (file) => state.units.get(file);
const pulls = (link) => link.directives.some((directive) => PULLS.includes(directive));
const risky = (link) => pulls(link) && !link.ordered;

function h(tag, props, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null) continue;
    if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else if (key.includes("-") || key === "role") element.setAttribute(key, value);
    else element[key] = value;
  }
  element.append(...children.flat().filter((child) => child != null && child !== false));
  return element;
}

function svg(tag, attributes, ...children) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value != null) element.setAttribute(key, value);
  }
  element.append(...children.flat());
  return element;
}

async function api(path, { method = "GET", body } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("无法连接到服务");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data;
}

const fileUrl = (file, resource) => `api/units/${encodeURIComponent(file)}/${resource}`;

let toastTimer;
function toast(message, kind = "info") {
  const element = $("toast");
  element.textContent = message;
  element.className = `toast ${kind}`;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (element.hidden = true), kind === "error" ? 8000 : 4000);
}

const editor = initEditor({
  request: (file, options) => api(fileUrl(file, "file"), options),
  units: () => state.graph.units,
  index: () => state.index,
  readDirectory,
  toast,
});

initLibrary(h, editor, () => state.graph?.units ?? []);

let generation = 0;
async function readDirectory() {
  const id = ++generation;
  try {
    const response = await fetch("api/graph", {
      headers: state.etag ? { "If-None-Match": state.etag } : {},
    });
    if (response.status === 304) return;
    const graph = await response.json();
    if (id !== generation) return;
    if (!response.ok) throw new Error(graph.error ?? "HTTP " + response.status);
    state.graph = graph;
    state.etag = response.headers.get("ETag");
    state.error = null;
    state.index = directoryIndex(graph.units);
    state.units = state.index.files;
    state.dependents = new Map();
    for (const other of graph.units) {
      other.search = [other.file, other.service, other.description, other.image, other.container_name, ...other.networks]
        .join("\n").toLowerCase();
      for (const link of other.links) {
        if (!link.unit) continue;
        if (!state.dependents.has(link.unit)) state.dependents.set(link.unit, []);
        state.dependents.get(link.unit).push({ other, link });
      }
    }
    state.issues = issues();
    state.flagged = new Set(state.issues.map((issue) => issue.file));
    const selected = unitOf(state.selected);
    if (state.selected && !selected && !dirty() && !saving()) {
      state.selected = null;
      state.tab = "file";
      editor.load(null);
      syncHash();
    } else {
      if (!selected && dirty()) state.tab = "file";
      editor.reconcile(selected);
    }
  } catch (error) {
    if (id !== generation) return;
    if (state.graph) return toast("目录读取失败：" + error.message, "error");
    state.error = error.message;
  }
  render();
}

function select(file, create = false) {
  if (file === state.selected) return;
  if (saving() || (dirty() && !confirm("放弃未保存的文件修改？"))) return syncHash();
  const wasEditing = editing();
  state.selected = file;
  if (!file || create) state.tab = "file";
  syncHash();
  if (wasEditing !== editing()) renderBoard();
  renderPanel();
  editor.load(editing() ? file : null, create);
  decorate();
  reveal();
}

const editing = () => state.selected !== null && state.tab === "file";
function changeTab(tab) {
  if (tab === state.tab || saving()) return;
  state.tab = tab;
  render();
  if (editing() && editor.current() !== state.selected) editor.load(state.selected);
}

let writing = false;
async function editDependency(op, directive, target, with_after = false) {
  if (writing || dirty()) return;
  const file = state.selected;
  const version = unitOf(file).version;
  writing = true;
  try {
    await api(fileUrl(file, "deps"), { method: "POST", body: { op, directive, target, version, with_after } });
    toast("已保存 " + file);
  } catch (error) {
    toast(error.message, "error");
  } finally {
    await readDirectory();
    writing = false;
  }
}

function hashFile() {
  try {
    const file = decodeURIComponent(location.hash.slice(1));
    return unitOf(file) || file === state.selected ? file : null;
  } catch {
    return null;
  }
}

function syncHash() {
  const hash = state.selected ? `#${encodeURIComponent(state.selected)}` : "";
  if (location.hash === hash) return;
  if (hash) location.hash = hash;
  else history.pushState(null, "", location.pathname + location.search);
}

function issues() {
  const { cycle, skipped, units } = state.graph;
  const found = [];
  if (cycle.length) {
    const loop = [...cycle, cycle[0]].map(stem).join(" → ");
    found.push({ level: "error", file: cycle[0], text: `After / Before 成环，每个都在等下一个：${loop}` });
  }
  for (const { file, reason } of skipped) {
    found.push({ level: "error", text: `无法分析 ${file}：${reason}` });
  }
  for (const unit of units) {
    if (unit.problem) found.push({ level: "error", file: unit.file, text: unit.file + " · " + unit.problem });
    conflicts(unit, state.index, (_, message) => {
      found.push({ level: "warn", file: unit.file, text: unit.file + " · " + message });
    });
  }
  return found;
}

function render() {
  renderTop();
  renderBoard();
  renderPanel();
  decorate();
  reveal();
}

function reveal() {
  if (state.selected) nodeOf(state.selected)?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderTop() {
  const graph = state.graph;
  $("dir").textContent = graph?.dir ?? "";
  if (!graph) return $("stats").replaceChildren();
  const links = graph.units.reduce((sum, unit) => sum + unit.links.filter((l) => l.unit).length, 0);
  const problems = state.issues.length;
  $("new").disabled = false;
  const showIssues = () => {
    select(null);
    $("panel").scrollIntoView({ block: "nearest" });
  };
  $("stats").replaceChildren(
    `${graph.units.length} 个单元 · ${links} 条单元间依赖 · `,
    problems
      ? h("button", { type: "button", className: "link", onclick: showIssues }, `${problems} 项提示`)
      : h("span", { className: "ok" }, "无静态提示"),
  );
}

function nodeButton(unit) {
  const flagged = unit.batch == null || state.flagged.has(unit.file);
  const node = h(
    "button",
    {
      type: "button",
      className: `node ${unit.autostart}${unit.batch == null ? " stuck" : ""}`,
      title: [unit.file, unit.description].filter(Boolean).join("\n"),
      onclick: () => select(unit.file),
    },
    h("span", { className: "node-name" }, editing() ? unit.file : stem(unit.file)),
    unit.autostart === "manual" && h("span", { className: "node-tag", title: "未推导出自动引入路径" }, "未引入"),
    flagged && h("span", { className: "node-flag", title: "有静态检查提示" }, "!"),
  );
  node.dataset.file = unit.file;
  return node;
}

const nodeOf = (file) => document.querySelector(`.node[data-file="${CSS.escape(file)}"]`);

function graphView(arranged) {
  const kinds = LEGEND.slice(0, 4).map(([kind]) => kind);
  const edges = svg(
    "svg",
    { class: "edges", width: arranged.width, height: arranged.height, "aria-hidden": "true" },
    svg(
      "defs",
      null,
      kinds.map((kind) =>
        svg(
          "marker",
          {
            id: `head-${kind}`,
            class: `head ${kind}`,
            viewBox: "0 0 10 10",
            refX: 9,
            refY: 5,
            markerWidth: 9,
            markerHeight: 9,
            markerUnits: "userSpaceOnUse",
            orient: "auto-start-reverse",
          },
          svg("path", { d: "M1,1.5 L9,5 L1,8.5 Z" }),
        ),
      ),
    ),
    arranged.edges.map((edge) => {
      const head = (file) => (edge.heads.has(file) ? `url(#head-${edge.kind})` : null);
      const group = svg(
        "g",
        { class: `edge ${edge.kind}${edge.ordered ? "" : " unordered"}` },
        svg("title", null, edge.labels.join("\n")),
        svg("path", { class: "hit", d: edge.path }),
        svg("path", {
          class: "line",
          d: edge.path,
          "marker-start": head(edge.from),
          "marker-end": head(edge.to),
        }),
      );
      Object.assign(group.dataset, { a: edge.a, b: edge.b });
      return group;
    }),
  );
  edges.style.top = `${HEADER}px`;

  const heads = arranged.columns.map((column) => {
    const label = column.batch == null ? "无法排序" : `第 ${column.batch + 1} 批`;
    const head = h("div", { className: `column-head${column.batch == null ? " stuck" : ""}` }, label);
    head.style.left = `${column.x}px`;
    head.style.width = `${NODE.width}px`;
    return head;
  });
  const nodes = arranged.nodes.map(({ unit, x, y }) => {
    const node = nodeButton(unit);
    Object.assign(node.style, { left: `${x}px`, top: `${y + HEADER}px`, width: `${NODE.width}px` });
    return node;
  });

  const canvas = h("div", { className: "canvas" }, edges, heads, nodes);
  canvas.style.width = `${arranged.width}px`;
  canvas.style.height = `${arranged.height + HEADER}px`;
  return h("div", { className: "graph" }, canvas);
}

function section(title, hint, ...content) {
  return h(
    "section",
    null,
    h("div", { className: "section-head" }, h("h2", null, title), h("p", { className: "hint" }, hint)),
    ...content,
  );
}

function renderBoard() {
  const board = $("board");
  const graph = state.graph;
  if (!graph) {
    const message = state.error ? `加载失败：${state.error}` : "加载中…";
    return board.replaceChildren(h("p", { className: state.error ? "alert error" : "empty" }, message));
  }

  if (editing()) {
    board.replaceChildren(
      h("div", { className: "list-title" }, h("h2", null, "Quadlet 文件"), h("button", { type: "button", className: "link", onclick: () => select(null) }, "依赖图")),
      h("div", { className: "files" }, graph.units.map(nodeButton)),
    );
    return;
  }
  if (!graph.units.length) {
    return board.replaceChildren(h("p", { className: "empty" }, `${graph.dir} 中没有 Quadlet 文件。点击「新建」开始编辑。`));
  }

  const networks = new Map();
  for (const unit of graph.units) {
    for (const network of unit.networks) networks.set(network, (networks.get(network) ?? 0) + 1);
  }
  if (!networks.has(state.network)) state.network = null;
  const filters = [...networks].sort().map(([network, count]) =>
    h(
      "button",
      {
        type: "button",
        className: "filter",
        "data-network": network,
        "aria-pressed": String(state.network === network),
        onclick: () => {
          state.network = state.network === network ? null : network;
          for (const filter of board.querySelectorAll(".filter")) {
            filter.setAttribute("aria-pressed", String(filter.dataset.network === state.network));
          }
          decorate();
        },
      },
      network,
      h("span", { className: "count" }, String(count)),
    ),
  );

  const arranged = arrange(graph.units);
  board.replaceChildren(
    filters.length ? h("div", { className: "filters" }, h("span", { className: "hint" }, "网络"), filters) : "",
    arranged.nodes.length
      ? section(
          "启动顺序",
          "按 After / Before 分批：同一列互不等待，右侧的列等左侧依赖就绪后启动。箭头指向被依赖的单元。",
          graphView(arranged),
        )
      : "",
    arranged.standalone.length
      ? section(
          `独立单元 · ${arranged.standalone.length}`,
          "未在 [Unit] 中声明与其他本地单元的依赖关系。",
          h("div", { className: "grid" }, arranged.standalone.map(nodeButton)),
        )
      : "",
  );
}

// Highlights that follow selection and filters without rebuilding the board.
function decorate() {
  const query = state.query.trim().toLowerCase();
  for (const node of document.querySelectorAll(".node")) {
    const unit = unitOf(node.dataset.file);
    const hit = unit.search.includes(query) && (editing() || !state.network || unit.networks.includes(state.network));
    node.hidden = editing() && !hit;
    node.classList.toggle("dim", !hit);
    node.classList.toggle("selected", unit.file === state.selected);
  }
  const edges = [...document.querySelectorAll(".edge")];
  const touches = (edge) => [edge.dataset.a, edge.dataset.b].includes(state.selected);
  const focused = edges.some(touches);
  for (const edge of edges) {
    edge.classList.toggle("active", touches(edge));
    edge.classList.toggle("dim", focused && !touches(edge));
  }
}

function chip(directive, remove) {
  return h(
    "span",
    { className: `chip ${strength([directive])}`, title: HELP[directive] },
    directive,
    remove &&
      h("button", { type: "button", "aria-label": `删除 ${directive}`, ...remove }, "×"),
  );
}

function explain(directives) {
  const has = (directive) => directives.includes(directive);
  const parts = [];
  if (has("BindsTo")) parts.push("启动时会拉起它，它一旦停止（含崩溃）本服务立刻停止");
  else if (has("Requires")) parts.push("启动时会拉起它，手动停止它时本服务也会停止");
  else if (has("Wants")) parts.push("启动时会顺带拉起它（它失败不影响本服务）");
  if (has("PartOf")) parts.push("重启/停止它时本服务会跟着重启/停止");
  if (has("After")) parts.push(pulls({ directives }) ? "会等它启动完成后再启动" : "只排序：等它启动完成后再启动，不会主动拉起它");
  if (has("Before")) parts.push("本服务会先于它启动");
  return `${parts.join("；")}。`;
}

function linkCard(link, locked) {
  const remove = (directive) => ({
    disabled: locked,
    onclick: () => editDependency("remove", directive, link.target),
  });
  return h(
    "li",
    { className: link.unit ? "card" : "card external" },
    h(
      "div",
      { className: "card-head" },
      link.unit
        ? h("button", { type: "button", className: "link", onclick: () => select(link.unit) }, stem(link.unit))
        : h("span", { className: "tag" }, "外部"),
      h("code", null, link.target),
    ),
    h("div", { className: "chips" }, link.directives.map((d) => chip(d, remove(d)))),
    link.unit && h("p", { className: "explain" }, explain(link.directives)),
    risky(link) &&
      h(
        "p",
        { className: "warning" },
        "没有 After，可能在它就绪前就启动。",
        h(
          "button",
          { type: "button", disabled: locked, onclick: () => editDependency("add", "After", link.target) },
          "补上 After",
        ),
      ),
  );
}

function dependencyForm(unit, locked) {
  const targets = state.graph.units.filter((other) => other !== unit).map((other) => other.service);
  const directive = h("select", { "aria-label": "指令" }, DIRECTIVES.map((d) => h("option", null, d)));
  const target = h("select", { "aria-label": "目标单元" }, targets.map((t) => h("option", null, t)));
  directive.value = state.form.directive;
  if (targets.includes(state.form.target)) target.value = state.form.target;
  const after = h("input", { type: "checkbox" });
  const label = h("label", null, after, "同时添加 After");
  const hint = h("p", { className: "hint" });
  const submit = h("button", { type: "submit", className: "primary" }, "添加");
  const sync = () => {
    state.form = { directive: directive.value, target: target.value };
    const link = unit.links.find((l) => l.target === target.value || unitOf(l.unit)?.service === target.value);
    const exists = link?.directives.includes(directive.value);
    hint.textContent = exists ? "该依赖已存在。" : HELP[directive.value];
    label.hidden = !PULLS.includes(directive.value) || link?.ordered;
    if (label.hidden) after.checked = false;
    submit.disabled = locked || !targets.length || !!exists;
  };
  sync();
  return h(
    "form",
    {
      className: "add",
      onchange: sync,
      onsubmit: (event) => {
        event.preventDefault();
        editDependency("add", directive.value, target.value, after.checked);
      },
    },
    directive, target, submit, label, hint,
  );
}

function dependenciesTab(unit) {
  const locked = dirty();
  const links = [...unit.links].sort((a, b) => !a.unit - !b.unit);
  const dependents = state.dependents.get(unit.file) ?? [];
  return [
    locked && h("p", { className: "alert warn" }, "文件有未保存的修改，保存或还原后才能在这里增删依赖。"),
    h("h3", null, "依赖于"),
    links.length
      ? h("ul", { className: "cards" }, links.map((link) => linkCard(link, locked)))
      : h("p", { className: "hint" }, "没有声明依赖。"),
    h("h3", null, "添加依赖"),
    dependencyForm(unit, locked),
    h("h3", null, "被依赖"),
    dependents.length
      ? h(
          "ul",
          { className: "cards" },
          dependents.map(({ other, link }) =>
            h(
              "li",
              { className: "card row" },
              h("button", { type: "button", className: "link", onclick: () => select(other.file) }, stem(other.file)),
              h("div", { className: "chips" }, link.directives.map((d) => chip(d))),
            ),
          ),
        )
      : h("p", { className: "hint" }, "没有单元依赖它。"),
  ];
}

function autostartText(unit) {
  if (unit.autostart === "enabled") return `安装目标为 ${unit.install.join(" ")}`;
  if (unit.autostart === "manual") return "未发现安装目标或拉起路径";
  const pullers = (state.dependents.get(unit.file) ?? [])
    .filter(({other, link}) => other.autostart !== "manual" && pulls(link));
  return "被 " + pullers.map(({other}) => stem(other.file)).join("、") + " 拉起";
}

function unitPanel(unit) {
  const meta = [
    ["镜像", unit.image],
    ["容器名", unit.container_name],
    ["Pod", unit.pod],
    ["网络", unit.networks.join("、")],
    ["引入方式", autostartText(unit)],
    ["推算批次", unit.batch == null ? "无法确定，受 After / Before 成环影响" : `第 ${unit.batch + 1} 批`],
  ];
  return [
    h(
      "header",
      { className: "panel-head" },
      h("div", null, h("h2", null, stem(unit.file)), h("code", null, `${unit.file} → ${unit.service}`)),
      h("button", { type: "button", className: "primary", onclick: () => changeTab("file") }, "编辑文件"),
      h("button", { type: "button", className: "close", "aria-label": "关闭", onclick: () => select(null) }, "×"),
    ),
    unit.description !== stem(unit.file) && h("p", { className: "description" }, unit.description),
    h(
      "dl",
      { className: "meta" },
      meta.filter(([, value]) => value).flatMap(([label, value]) => [h("dt", null, label), h("dd", null, value)]),
    ),
    ...dependenciesTab(unit),
  ];
}

function overviewPanel() {
  const found = state.issues;
  return [
    h("h2", null, "诊断"),
    found.length
      ? h(
          "ul",
          { className: "issues" },
          found.map(({ level, file, text }) =>
            h(
              "li",
              { className: level },
              file ? h("button", { type: "button", className: "link", onclick: () => select(file) }, text) : text,
            ),
          ),
        )
      : h("p", { className: "ok" }, "静态检查未发现问题。"),
    h("h2", null, "图例"),
    h(
      "ul",
      { className: "legend" },
      LEGEND.map(([kind, label]) => h("li", null, h("span", { className: `swatch ${kind}` }), label)),
      h("li", null, h("span", { className: "node-tag" }, "未引入"), "未推导出自动引入路径"),
    ),
    h("h2", null, "指令速查"),
    h("dl", { className: "help" }, DIRECTIVES.flatMap((d) => [h("dt", null, `${d}=`), h("dd", null, HELP[d])])),
    h(
      "p",
      { className: "hint" },
      "经验法则：普通服务用 Wants + After；数据库这类硬前置用 Requires + After；想跟着数据库一起重启再加 PartOf。",
    ),
  ];
}

function renderPanel() {
  const unit = unitOf(state.selected);
  document.body.classList.toggle("has-selection", !!state.selected);
  document.body.classList.toggle("editing", editing());
  $("workspace").hidden = !editing();
  $("panel").hidden = editing();
  if (editing()) {
    $("filename").textContent = state.selected;
    $("deps").disabled = !unit || draft() === state.selected;
    return;
  }
  $("panel").replaceChildren(
    ...(unit ? unitPanel(unit) : state.graph ? overviewPanel() : []).filter(Boolean),
  );
}

$("search").addEventListener("input", (event) => {
  state.query = event.target.value;
  decorate();
});
$("close").onclick = () => select(null);
$("deps").onclick = () => changeTab("deps");
$("type").append(...Object.keys(TYPES).map((group) => h("option", null, "." + group.toLowerCase())));
$("new").onclick = () => {
  $("name").value = "";
  $("name").setCustomValidity("");
  $("create").showModal();
};
$("cancel").onclick = () => $("create").close();
$("new-form").oninput = () => $("name").setCustomValidity("");
$("new-form").onsubmit = (event) => {
  event.preventDefault();
  const name = $("name");
  const suffix = $("type").value;
  const file = name.value.endsWith(suffix) ? name.value : name.value + suffix;
  if (!/^[a-zA-Z0-9@_:-][a-zA-Z0-9@_.:-]*$/.test(file) || unitOf(file) || file === draft()) {
    name.setCustomValidity(unitOf(file) || file === draft() ? "已有同名文件" : "请使用字母、数字或 @ _ . : -，不能以点开头");
    name.reportValidity();
    return;
  }
  $("create").close();
  select(file, true);
};
addEventListener("hashchange", () => select(hashFile()));
addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !document.querySelector("dialog[open]") && !event.target.closest?.("input, textarea, select")) select(null);
});
addEventListener("beforeunload", (event) => {
  if (dirty() || saving()) event.preventDefault();
});
await readDirectory();
select(hashFile());
