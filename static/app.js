import { NODE, arrange, strength } from "./layout.js";

const HELP = {
  Requires:
    "强依赖：启动本服务会一起启动它；它启动失败则本服务失败；它被停止时本服务也停止。只管“要不要”，不管先后顺序，通常配合 After 使用。",
  Wants: "弱依赖：启动本服务会顺带启动它，但它失败或不存在都不影响本服务。推荐的默认选择。",
  After: "只定顺序：如果两者都要启动，等它启动完成后才启动本服务。不会主动拉起它。",
  Before: "只定顺序：本服务先于它启动。不会主动拉起它。",
  BindsTo: "最强依赖：它无论因何停止（包括崩溃退出），本服务都立刻停止。通常配合 After 使用。",
  PartOf:
    "单向联动：停止/重启它时，本服务也跟着停止/重启；反过来操作本服务不影响它。不影响启动，也不管顺序。",
};
const DIRECTIVES = Object.keys(HELP);
const PULLS = ["Requires", "Wants", "BindsTo"];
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
  snapshot: "",
  error: null,
  selected: null,
  tab: "deps",
  query: "",
  network: null,
  form: { directive: DIRECTIVES[0], target: null },
};

const $ = (id) => document.getElementById(id);
const stem = (file) => file.replace(/\.container$/, "");
const unitOf = (file) => state.graph?.units.find((unit) => unit.file === file);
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

// ---------------------------------------------------------------- file editor

const editor = {
  file: null,
  saved: "",
  version: null,
  area: h("textarea", {
    className: "editor",
    spellcheck: false,
    wrap: "off",
    "aria-label": "单元文件内容",
    oninput: () => syncEditor(),
  }),
  status: h("span", { className: "file-status" }),
  revert: h("button", { type: "button", onclick: () => loadEditor(state.selected) }, "还原"),
  save: h("button", { type: "button", className: "primary", onclick: () => saveEditor() }, "保存"),
};

const dirty = () => editor.file !== null && editor.area.value !== editor.saved;

function syncEditor() {
  const loaded = editor.file !== null;
  editor.area.disabled = !loaded;
  editor.save.disabled = editor.revert.disabled = !dirty();
  editor.status.textContent = !loaded ? "加载中…" : dirty() ? "有未保存的修改" : "与磁盘一致";
  editor.status.classList.toggle("dirty", dirty());
}

function resetEditor() {
  editor.file = null;
  editor.area.value = "";
  syncEditor();
}

async function loadEditor(file) {
  resetEditor();
  try {
    const { content, version } = await api(fileUrl(file, "file"));
    if (state.selected !== file) return;
    Object.assign(editor, { file, saved: content, version });
    editor.area.value = content;
  } catch (error) {
    if (state.selected === file) editor.status.textContent = `加载失败：${error.message}`;
    return;
  }
  syncEditor();
}

async function saveEditor() {
  const { file, version } = editor;
  const content = editor.area.value;
  editor.save.disabled = true;
  try {
    const saved = await api(fileUrl(file, "file"), { method: "PUT", body: { content, version } });
    if (editor.file === file) Object.assign(editor, { saved: content, version: saved.version });
    toast(`已写入 ${file}，daemon-reload 后生效`);
    await refresh();
  } catch (error) {
    toast(`保存失败：${error.message}`, "error");
  }
  syncEditor();
}

// ---------------------------------------------------------------- actions

async function refresh() {
  try {
    const graph = await api("api/graph");
    const snapshot = JSON.stringify(graph);
    state.error = null;
    if (snapshot === state.snapshot) return;
    Object.assign(state, { graph, snapshot });
    if (state.selected && !unitOf(state.selected)) {
      state.selected = null;
      resetEditor();
      syncHash();
    }
  } catch (error) {
    if (state.graph) return toast(`刷新失败：${error.message}`, "error");
    state.error = error.message;
  }
  render();
}

function select(file) {
  if (file === state.selected) return;
  if (dirty() && !confirm("放弃未保存的文件修改？")) return syncHash();
  state.selected = file;
  resetEditor();
  syncHash();
  renderPanel();
  decorate();
  reveal();
}

async function editDependency(op, directive, target) {
  const file = state.selected;
  try {
    await api(fileUrl(file, "deps"), { method: "POST", body: { op, directive, target } });
    toast(`已写入 ${file}，daemon-reload 后生效`);
    resetEditor();
    await refresh();
  } catch (error) {
    toast(`${op === "add" ? "添加" : "删除"}失败：${error.message}`, "error");
  }
}

function hashFile() {
  try {
    const file = decodeURIComponent(location.hash.slice(1));
    return unitOf(file) ? file : null;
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

// ---------------------------------------------------------------- rendering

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
    for (const link of unit.links.filter(risky)) {
      const target = link.unit ? stem(link.unit) : link.target;
      found.push({
        level: "warn",
        file: unit.file,
        text: `${stem(unit.file)} 会拉起 ${target}，但两者没有 After / Before 顺序`,
      });
    }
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
  const problems = issues().length;
  const showIssues = () => {
    select(null);
    $("panel").scrollIntoView({ block: "nearest" });
  };
  $("stats").replaceChildren(
    `${graph.units.length} 个单元 · ${links} 条单元间依赖 · `,
    problems
      ? h("button", { type: "button", className: "link", onclick: showIssues }, `${problems} 个问题`)
      : h("span", { className: "ok" }, "无问题"),
  );
}

function nodeButton(unit) {
  const flagged = unit.batch == null || unit.links.some(risky);
  const node = h(
    "button",
    {
      type: "button",
      className: `node ${unit.autostart}${unit.batch == null ? " stuck" : ""}`,
      title: [unit.file, unit.description].filter(Boolean).join("\n"),
      onclick: () => select(unit.file),
    },
    h("span", { className: "node-name" }, stem(unit.file)),
    unit.autostart === "manual" && h("span", { className: "node-tag", title: "不随开机启动" }, "手动"),
    flagged && h("span", { className: "node-flag", title: "存在依赖问题" }, "!"),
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

  if (!graph.units.length) {
    return board.replaceChildren(h("p", { className: "empty" }, `${graph.dir} 中没有 .container 文件。`));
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
        "aria-pressed": String(state.network === network),
        onclick: () => {
          state.network = state.network === network ? null : network;
          renderBoard();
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
          "与其他单元没有依赖关系。",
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
    const text = [unit.file, unit.service, unit.description, unit.image, ...unit.networks]
      .join("\n")
      .toLowerCase();
    const hit = text.includes(query) && (!state.network || unit.networks.includes(state.network));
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
  else if (has("Requires")) parts.push("启动时会拉起它，它启动失败或被停止则本服务也失败/停止");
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
  const hint = h("p", { className: "hint" }, HELP[directive.value]);
  const remember = () => {
    state.form = { directive: directive.value, target: target.value };
    hint.textContent = HELP[directive.value];
  };
  return h(
    "form",
    {
      className: "add",
      onchange: remember,
      onsubmit: (event) => {
        event.preventDefault();
        editDependency("add", directive.value, target.value);
      },
    },
    directive,
    target,
    h("button", { type: "submit", className: "primary", disabled: locked || !targets.length }, "添加"),
    hint,
  );
}

function dependenciesTab(unit) {
  const locked = dirty();
  const links = [...unit.links].sort((a, b) => !a.unit - !b.unit);
  const dependents = state.graph.units.flatMap((other) =>
    other.links.filter((link) => link.unit === unit.file).map((link) => ({ other, link })),
  );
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

function fileTab(unit) {
  if (editor.file !== unit.file) loadEditor(unit.file);
  return [editor.area, h("div", { className: "file-bar" }, editor.status, editor.revert, editor.save)];
}

function autostartText(unit) {
  if (unit.autostart === "enabled") return `是，${unit.install.join(" ")}`;
  if (unit.autostart === "manual") return "否，没有 [Install]，也没有自启单元拉起它";
  const pullers = state.graph.units.filter(
    (other) => other.autostart !== "manual" && other.links.some((l) => l.unit === unit.file && pulls(l)),
  );
  return `是，被 ${pullers.map((other) => stem(other.file)).join("、")} 拉起`;
}

function unitPanel(unit) {
  const meta = [
    ["镜像", unit.image],
    ["容器名", unit.container_name],
    ["Pod", unit.pod],
    ["网络", unit.networks.join("、")],
    ["开机自启", autostartText(unit)],
    ["启动批次", unit.batch == null ? "无法确定，受 After / Before 成环影响" : `第 ${unit.batch + 1} 批`],
  ];
  const tab = (id, label) =>
    h(
      "button",
      {
        type: "button",
        role: "tab",
        "aria-selected": String(state.tab === id),
        onclick: () => {
          state.tab = id;
          renderPanel();
        },
      },
      label,
    );
  return [
    h(
      "header",
      { className: "panel-head" },
      h("div", null, h("h2", null, stem(unit.file)), h("code", null, `${unit.file} → ${unit.service}`)),
      h("button", { type: "button", className: "close", "aria-label": "关闭", onclick: () => select(null) }, "×"),
    ),
    unit.description !== stem(unit.file) && h("p", { className: "description" }, unit.description),
    h(
      "dl",
      { className: "meta" },
      meta.filter(([, value]) => value).flatMap(([label, value]) => [h("dt", null, label), h("dd", null, value)]),
    ),
    h("div", { className: "tabs", role: "tablist" }, tab("deps", "依赖"), tab("file", "文件")),
    ...(state.tab === "deps" ? dependenciesTab(unit) : fileTab(unit)),
  ];
}

function overviewPanel() {
  const found = issues();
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
      : h("p", { className: "ok" }, "未发现依赖问题。"),
    h("h2", null, "图例"),
    h(
      "ul",
      { className: "legend" },
      LEGEND.map(([kind, label]) => h("li", null, h("span", { className: `swatch ${kind}` }), label)),
      h("li", null, h("span", { className: "node-tag" }, "手动"), "不随开机启动"),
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
  document.body.classList.toggle("has-selection", Boolean(unit));
  $("panel").replaceChildren(
    ...(unit ? unitPanel(unit) : state.graph ? overviewPanel() : []).filter(Boolean),
  );
}

// ---------------------------------------------------------------- wiring

$("search").addEventListener("input", (event) => {
  state.query = event.target.value;
  decorate();
});
$("refresh").addEventListener("click", refresh);
addEventListener("hashchange", () => select(hashFile()));
addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.target.closest?.("input, textarea, select")) select(null);
});
addEventListener("beforeunload", (event) => {
  if (dirty()) event.preventDefault();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});

syncEditor();
await refresh();
select(hashFile());
