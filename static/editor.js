import { complete, inspect, template } from "./quadlet.js";
import { moveSetting } from "./catalog.js";
import { explain } from "./analysis.js";
import { manual, meaning } from "./reference.js";

const $ = (id) => document.getElementById(id);
const area = $("editor");
const menu = $("suggestions");
const lineHeight = 23;
const top = 12;
let lines = [];
let issues = [];
let entries = [];
let selectedEntry;
let suggestion;
let active;
let firstVisible;
let loadId = 0;
let file = null;
let saved = "";
let version = null;
let eol;
let busy = false;
let loading = false;
let stale = false;
let error = "";

export const dirty = () => file !== null && (!version || area.value !== saved);
export const saving = () => busy;
export const draft = () => file && !version ? file : null;

function span(text, kind) {
  const element = document.createElement("span");
  element.textContent = text;
  element.className = kind;
  return element;
}

function paint(reset = false) {
  const first = Math.floor(area.scrollTop / lineHeight);
  const syntax = $("syntax");
  const gutter = $("numbers");
  const y = first * lineHeight - area.scrollTop;
  syntax.style.transform = "translate(" + -area.scrollLeft + "px," + y + "px)";
  gutter.style.transform = "translateY(" + y + "px)";
  if (!reset && first === firstVisible) return;
  firstVisible = first;
  const visible = lines.slice(first, first + Math.ceil(area.clientHeight / lineHeight) + 1);
  const tokens = [];
  const numbers = [];
  visible.forEach((line, i) => {
    const index = first + i;
    const issue = issues.find((item) => item.line === index);
    numbers.push(span(index + 1 + "\n", issue ? issue.error ? "error" : "warn" : ""));
    const eq = line.indexOf("=");
    if (/^\s*[;#]/.test(line)) tokens.push(span(line, "comment"));
    else if (/^\s*\[/.test(line)) tokens.push(span(line, "heading"));
    else if (eq > 0) tokens.push(span(line.slice(0, eq), "key"), line.slice(eq));
    else tokens.push(line);
    tokens.push("\n");
  });
  syntax.replaceChildren(...tokens);
  gutter.replaceChildren(...numbers);
}

function jump(line) {
  const offset = lines.slice(0, line).reduce((n, s) => n + s.length + 1, 0);
  area.focus();
  area.setSelectionRange(offset, offset + lines[line].length);
  area.scrollTop = (line - 3) * lineHeight;
  area.scrollLeft = 0;
  dismiss();
  position();
}

function referenceFor(entry) {
  return entry?.key && !meaning(entry.section, entry.key) ? entry.places?.[0] : entry;
}

function position() {
  const cursor = area.selectionEnd;
  const text = area.value;
  let row = 1;
  let start = 0;
  for (;;) {
    const next = text.indexOf("\n", start);
    if (next < 0 || next >= cursor) break;
    row++;
    start = next + 1;
  }
  const column = cursor - start + 1;
  $("position").textContent = "行 " + row + "，列 " + column + (eol === "\r\n" ? " · CRLF" : " · LF");
  const entry = entries.find((item) => item.line <= row - 1 && item.end >= row - 1);
  if (selectedEntry !== entry) {
    selectedEntry = entry;
    $("current-option").hidden = !entry;
    const ref = referenceFor(entry);
    if (entry) {
      $("current-name").textContent = ref && ref !== entry ? "建议位置" : "[" + entry.section + "] " + (entry.key ?? "");
      $("current-help").textContent = explain(entry);
      $("show-example").hidden = !ref?.key;
    }
    $("manual").href = manual(ref?.section ?? "Container", ref?.key);
  }
  return { row, column };
}

function status() {
  const changed = dirty();
  area.disabled = !file || loading;
  area.readOnly = busy;
  $("save").disabled = busy || loading || !changed || issues.some((item) => item.error);
  $("library-open").disabled = $("complete").disabled = busy || loading || !file;
  $("revert").disabled = busy || loading || !changed;
  $("revert").textContent = draft() ? "重置模板" : "撤销修改";
  $("status").textContent = error || (busy ? "保存中…" : loading ? "加载中…" :
    stale ? "磁盘文件已变化，草稿已保留" : draft() ? "新文件 · 未保存" : changed ? "未保存" : "已保存");
  $("status").classList.toggle("dirty", changed || stale || !!error);
}

function renderOptions() {
  const list = $("option-list");
  list.replaceChildren();
  if (!$("options").open) return;
  const groups = new Map();
  for (const entry of entries) {
    if (!entry.key) continue;
    const id = entry.section + "." + entry.key;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(entry);
  }
  for (const items of groups.values()) {
    const first = items[0];
    const row = document.createElement("div");
    row.append(span("[" + first.section + "] " + first.key, "option-name"));
    const description = document.createElement("p");
    description.textContent = items.length > 1 ? explain({ ...first, value: "" }) : explain(first);
    row.append(description);
    for (const item of items) {
      const button = document.createElement("button");
      button.textContent = "第 " + (item.line + 1) + " 行";
      button.onclick = () => jump(item.line);
      row.append(button);
    }
    list.append(row);
  }
}

function dismiss() {
  suggestion = null;
  menu.hidden = true;
}

function highlight(index) {
  active = index;
  for (const [i, item] of Array.from(menu.children).entries()) {
    item.setAttribute("aria-selected", i === active);
  }
  menu.children[index].scrollIntoView({ block: "nearest" });
}

export function initEditor({ request, units, index, readDirectory, toast }) {
  function update() {
    const result = file ? inspect(area.value, file, index()) : { lines: [], issues: [], entries: [] };
    ({ lines, issues, entries } = result);
    $("summary").textContent = result.summary ?? "";
    $("service").textContent = result.service ?? "";
    $("options-label").textContent = "逐项说明 · " + entries.filter((e) => e.key).length;
    renderOptions();
    selectedEntry = null;
    $("checks").textContent = !file ? "" : issues.length ? issues.length + " 项提示" : "未发现静态问题";
    $("checks").className = issues.length ? "warn" : "ok";
    $("diagnostics").replaceChildren(...issues.map(({ line, message, error, misplaced }) => {
      const button = document.createElement("button");
      button.className = error ? "error" : "warn";
      button.textContent = "第 " + (line + 1) + " 行  " + message;
      button.onclick = () => jump(line);
      if (!misplaced) return button;
      const row = document.createElement("div");
      row.className = "placement";
      row.append(button);
      for (const place of misplaced.places) {
        const fix = document.createElement("button");
        fix.type = "button";
        fix.textContent = place.section === misplaced.section ? "改为 " + place.key : "移至 [" + place.section + "]";
        fix.onclick = () => relocate(area.value, misplaced, place);
        row.append(fix);
      }
      return row;
    }));
    status();
    paint(true);
    position();
  }

  function relocate(text, entry, place) {
    if (busy || loading || !entry) return;
    const result = moveSetting(text, file, entry, place);
    if (result.error) return toast(result.error, "error");
    area.value = result.text;
    error = "";
    update();
    jump(result.line);
    area.setSelectionRange(area.selectionEnd, area.selectionEnd);
  }

  function accept(index) {
    const { options, from, to, places } = suggestion;
    dismiss();
    if (places) {
      const text = area.value.slice(0, from) + options[index] + area.value.slice(to);
      const row = area.value.slice(0, from).split("\n").length - 1;
      const entry = inspect(text, file).entries.find((e) => e.line === row && e.key === places[index].key);
      return relocate(text, entry, places[index]);
    }
    area.focus();
    area.setRangeText(options[index], from, to, "end");
    update();
  }

  function suggest(explicit) {
    dismiss();
    if (area.selectionStart !== area.selectionEnd || !file || busy) return;
    const match = complete(area.value, area.selectionEnd, file, units(), explicit);
    if (!match) {
      if (explicit) toast("此处没有补全建议");
      return;
    }
    suggestion = match;
    menu.replaceChildren(...match.options.map((option, i) => {
      const button = document.createElement("button");
      button.setAttribute("role", "option");
      button.textContent = option;
      if (match.places) button.append(span("移至 [" + match.places[i].section + "]", "destination"));
      button.onmousedown = (event) => event.preventDefault();
      button.onclick = () => accept(i);
      return button;
    }));
    const { row, column } = position();
    const y = top + (row - 1) * lineHeight - area.scrollTop;
    menu.hidden = false;
    menu.style.left = Math.max(0, Math.min(area.offsetLeft + (column - 1) * 8 - area.scrollLeft,
      $("source").clientWidth - menu.offsetWidth)) + "px";
    menu.style.top = Math.max(0, y + lineHeight + menu.offsetHeight > area.clientHeight && y >= menu.offsetHeight
      ? y - menu.offsetHeight : Math.min(y + lineHeight, area.clientHeight - menu.offsetHeight)) + "px";
    highlight(0);
  }

  async function save() {
    if ($("save").disabled) return;
    dismiss();
    const text = area.value;
    const content = eol === "\n" ? text : text.replaceAll("\n", eol);
    busy = true;
    error = "";
    status();
    try {
      const result = await request(file, version
        ? { method: "PUT", body: { content, version } }
        : { method: "POST", body: { content } });
      saved = text;
      version = result.version;
      stale = false;
      toast("已保存 " + file);
      await readDirectory();
    } catch (err) {
      error = err.message;
      toast("保存失败：" + error, "error");
    } finally {
      busy = false;
      status();
    }
  }

  area.oninput = (event) => {
    error = "";
    update();
    if (event.isComposing || event.inputType !== "insertText") dismiss();
    else suggest(false);
  };
  area.onkeydown = (event) => {
    if (event.isComposing) return;
    const key = event.key;
    if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === "s") {
      event.preventDefault();
      save();
    } else if (event.ctrlKey && event.code === "Space") {
      event.preventDefault();
      suggest(true);
    } else if (suggestion) {
      const n = suggestion.options.length;
      if (["ArrowUp", "ArrowDown"].includes(key)) {
        event.preventDefault();
        highlight((active + (key === "ArrowUp" ? n - 1 : 1)) % n);
      } else if (key === "Tab" && !event.shiftKey) {
        event.preventDefault();
        accept(active);
      } else dismiss();
    }
  };
  area.onblur = dismiss;
  area.onclick = dismiss;
  area.onselectionchange = position;
  area.onscroll = () => {
    dismiss();
    paint();
  };
  new ResizeObserver(() => paint(true)).observe(area);
  $("complete").onclick = () => {
    area.focus();
    suggest(true);
  };
  $("save").onclick = save;
  $("revert").onclick = () => {
    if (!dirty() || !confirm("撤销本次所有未保存的修改？")) return;
    dismiss();
    area.value = saved;
    error = "";
    update();
  };
  $("options").ontoggle = renderOptions;
  $("readout").onclick = () => {
    $("analysis").hidden = !$("analysis").hidden;
    $("readout").setAttribute("aria-pressed", !$("analysis").hidden);
  };

  async function load(name, create = false) {
    const id = ++loadId;
    dismiss();
    loading = !!name;
    error = "";
    if (!name || file !== name) {
      file = null;
      saved = area.value = "";
      stale = false;
      update();
    } else status();
    if (!name) return;
    try {
      const data = create ? { content: template(name), version: null } : await request(name);
      if (loadId !== id) return;
      $("analysis").scrollTop = 0;
      loading = stale = false;
      file = name;
      version = data.version;
      eol = data.content.includes("\r\n") ? "\r\n" : "\n";
      area.value = data.content;
      saved = area.value;
      area.setSelectionRange(0, 0);
      area.scrollTop = area.scrollLeft = 0;
      update();
      if (create) {
        const at = saved.indexOf("=\n");
        area.focus();
        area.setSelectionRange(at < 0 ? saved.length : at + 1, at < 0 ? saved.length : at + 1);
      }
    } catch (err) {
      if (id !== loadId) return;
      loading = false;
      error = "加载失败：" + err.message;
      status();
    }
  }

  function reconcile(unit) {
    if (!file || busy || loading || draft()) return;
    stale = version !== unit?.version;
    if (stale && !dirty()) load(null);
    else if (dirty()) update();
    else status();
  }

  function libraryTarget() {
    if ($("workspace").hidden || !file || loading || busy) return null;
    const text = area.value;
    const name = file;
    function apply(change) {
      if (file !== name || busy || loading || text !== area.value) {
        return toast("当前草稿已改变，请重新选择配置", "error");
      }
      if (change.locate != null) return jump(change.locate);
      const { at, insert, select, line } = change;
      area.focus();
      area.setRangeText(insert, at, at, "end");
      const length = insert.trimEnd().length - (select - at);
      area.setSelectionRange(select, select + length);
      area.scrollTop = (line - 3) * lineHeight;
      area.scrollLeft = 0;
      error = "";
      update();
    }
    return { text, file, entries, apply };
  }

  return {
    load, reconcile, libraryTarget,
    current: () => file,
    currentKey() {
      const ref = referenceFor(selectedEntry);
      return ref && ref.section + "." + ref.key;
    },
  };
}
