import { catalog, categories, planInsertion, searchCatalog } from "./catalog.js";
import { directoryHelp, fields, manual, meaning, placements } from "./reference.js";
import { groupOf, values } from "./quadlet.js";
import { portMapping } from "./analysis.js";

const $ = (id) => document.getElementById(id);

export function initLibrary(h, editor, units) {
  const dialog = $("library");
  const search = $("library-search");
  const category = $("library-category");
  const scope = $("library-scope");
  const results = $("library-results");
  const detail = $("library-detail");
  const controls = $("library-fields");
  const action = $("library-insert");
  const note = $("library-note");
  const preview = $("library-preview");
  const used = new Map();
  let target, selected, readValue, plan, validate;

  category.append(new Option("全部用途", ""), ...categories.map((name) => new Option(name, name)));
  scope.append(new Option("当前文件", "current"), new Option("全部类型", ""),
    ...Array.from(fields.keys(), (section) => new Option("[" + section + "]", section)));

  function apply(change) {
    const doc = target;
    dialog.close();
    doc.apply(change);
  }

  function update() {
    const { section, key, multiple } = selected;
    const value = readValue().trim();
    preview.textContent = "[" + section + "]\n" + key + "=" + value;
    $("library-copy").textContent = "复制";
    $("library-directory").textContent = directoryHelp(key, value, target ? groupOf(target.file) : "Container");
    const invalidPort = key === "PublishPort" && value && !/[%$]/.test(value) && !portMapping(value);
    const error = invalidPort ? "请核对端口和协议，两个端口范围须等长。" : validate?.() ?? "";
    note.textContent = error;
    action.hidden = !target;
    if (!target) return;
    plan = planInsertion(target.text, target.file, target.entries, selected, value);
    const locate = plan.locate != null;
    action.disabled = !locate && !!(plan.error || error);
    const existing = used.get(selected.id);
    action.textContent = locate ? "定位已有配置 · 第 " + (plan.locate + 1) + " 行" :
      multiple && existing ? "追加到 [" + section + "]" : "插入到 [" + section + "]";
    note.textContent = locate ? "已有配置会保留，可跳转到原行修改。" :
      plan.error || error || (target.entries.some((e) => e.section === section) ?
        "只修改当前草稿，保存后写入文件。" : "将创建 [" + section + "] 段并插入草稿。");
  }

  function buildFields(raw = false, initial = selected.example) {
    const { section, key } = selected;
    validate = null;
    const choices = [...new Set(values(section, key, units(), target?.file))];
    const custom = ["PublishPort", "Volume", "Environment"].includes(key);
    controls.replaceChildren();
    function input(label, value, options = []) {
      const id = "choice-" + controls.childElementCount;
      const field = h("input", { type: "text", value, autocomplete: "off", spellcheck: false });
      const list = options.length ? h("datalist", { id },
        options.map((v) => h("option", { value: v }))) : null;
      if (list) field.setAttribute("list", id);
      controls.append(h("label", null, label, field, list));
      return field;
    }

    if (custom) {
      controls.append(h("button", { className: "link", type: "button", onclick: () => {
        const value = readValue();
        if (raw && key === "PublishPort" && !portMapping(value)) {
          note.textContent = "请先填写有效的端口映射，或点击填入示例。";
          return;
        }
        buildFields(!raw, value);
      } },
        raw ? "分项填写" : "直接填写"));
    }
    if (!raw && key === "PublishPort") {
      const port = portMapping(initial);
      const ip = input("宿主机地址（可空）", port.ip, ["127.0.0.1", "0.0.0.0", "[::1]", "[::]"]);
      const host = input("宿主机端口（可空）", port.host ?? "");
      const dest = input("容器端口", port.dest);
      const protocol = h("select", { "aria-label": "协议" }, ["tcp", "udp", "sctp"].map((p) => h("option", null, p)));
      protocol.value = port.protocol;
      controls.append(h("label", null, "协议", protocol));
      readValue = () => {
        const address = ip.value.trim();
        const prefix = address ? address + ":" : "";
        return prefix + (address || host.value.trim() ? host.value.trim() + ":" : "") +
          dest.value.trim() + "/" + protocol.value;
      };
    } else if (!raw && key === "Volume") {
      const parts = initial.split(":");
      const [src, dest, options = ""] = parts[1]?.startsWith("/") ? parts : ["", ...parts];
      const source = input("宿主机目录或卷", src, choices.map((v) => v.replace(/:$/, "")));
      const path = input("容器内目录", dest);
      const flags = input("挂载选项（可空）", options, ["ro", "rw", "ro,Z", "rw,Z", "rw,z"]);
      validate = () => path.value.trim().startsWith("/") ? "" : "容器内目录应为绝对路径。";
      readValue = () => (source.value.trim() ? source.value.trim() + ":" : "") +
        path.value.trim() + (flags.value.trim() ? ":" + flags.value.trim() : "");
    } else if (!raw && key === "Environment") {
      let pair = initial;
      if (pair.startsWith('"')) {
        try { pair = JSON.parse(pair); } catch { return buildFields(true, initial); }
      }
      const at = pair.indexOf("=");
      const variable = input("变量名", at < 0 ? pair : pair.slice(0, at));
      const content = input("变量值", at < 0 ? "" : pair.slice(at + 1));
      validate = () => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(variable.value.trim()) ? "" : "请填写有效的变量名。";
      readValue = () => {
        const pair = variable.value.trim() + "=" + content.value;
        return /[\s"\\']/.test(pair) ? JSON.stringify(pair) : pair;
      };
    } else {
      const value = input("配置值", initial, choices);
      readValue = () => value.value;
      if (choices.length) {
        const shortcuts = choices.slice(0, 8).map((choice) =>
          h("button", { type: "button", onclick: () => { value.value = choice; update(); } }, choice));
        controls.append(h("div", { className: "library-choices" }, shortcuts));
      }
    }
    update();
  }

  function select(item, open = false) {
    selected = item;
    results.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
    results.querySelector('[data-id="' + item.id + '"]').setAttribute("aria-pressed", "true");
    const { key, section, description, example, multiple } = item;
    $("library-section").textContent = "[" + section + "]";
    $("library-role").textContent = ({
      Unit: "依赖与条件", Service: "宿主机服务", Install: "安装关系", Quadlet: "生成规则", Container: "容器设置",
    })[section] ?? "资源设置";
    $("library-kind").textContent = multiple ? "可重复" : "单项";
    $("library-doc").href = manual(section, key);
    $("library-key").textContent = key;
    $("library-description").textContent = description;
    const other = placements(target ? groupOf(target.file) : "Container", key)
      .filter((p) => p.section !== section);
    $("library-places").replaceChildren(...other.map((p) => h("div", null,
      h("button", { type: "button", className: "link", onclick: () => {
        search.value = p.key;
        scope.value = p.section;
        category.value = "";
        $("unused").checked = false;
        filter(p.section + "." + p.key);
      } }, "[" + p.section + "] " + p.key),
      h("p", null, meaning(p.section, p.key)),
    )));
    $("library-example").textContent = key + "=" + example;
    const locations = used.get(item.id) ?? [];
    $("library-used").replaceChildren(...locations.map((entry) => h("button",
      { type: "button", className: "link", onclick: () => apply({ locate: entry.line }) },
      "第 " + (entry.line + 1) + " 行")));
    buildFields(false, key === "Creds" ? "" : example);
    detail.scrollTop = 0;
    if (open) dialog.classList.add("show-detail");
  }

  function filter(preferred) {
    dialog.classList.remove("show-detail");
    const items = searchCatalog({
      file: target?.file, scope: scope.value, category: category.value, query: search.value,
    }).filter((item) => !$("unused").checked || !used.has(item.id));
    $("result-count").textContent = items.length + " 项配置";
    results.replaceChildren(...items.map((item) => h("button", {
      type: "button", "data-id": item.id, onclick: () => select(item, true),
    }, h("strong", null, item.key), h("span", null, item.section),
    used.has(item.id) && h("span", { className: "ok" }, "已配置"), h("small", null, item.description))));
    results.scrollTop = 0;
    detail.hidden = !items.length;
    $("library-empty").hidden = !!items.length;
    if (items.length) {
      const at = items.findIndex((item) => item.id === preferred);
      select(items[Math.max(0, at)], at >= 0);
      if (at > 0) results.children[at].scrollIntoView({ block: "nearest" });
    }
  }

  function open(preferred) {
    if (document.querySelector("dialog[open]")) return;
    target = editor.libraryTarget();
    used.clear();
    for (const entry of target?.entries ?? []) {
      if (!entry.key) continue;
      const id = entry.section + "." + entry.key;
      if (!used.has(id)) used.set(id, []);
      used.get(id).push(entry);
    }
    $("library-file").textContent = target?.file ?? "全部 " + catalog.length + " 项";
    $("unused-label").hidden = !target;
    $("unused").checked = false;
    scope.options[0].hidden = !target;
    scope.value = target ? "current" : "";
    category.value = search.value = "";
    dialog.showModal();
    filter(preferred);
    search.focus();
  }

  $("browse").onclick = $("library-open").onclick = () => open();
  $("show-example").onclick = () => open(editor.currentKey());
  $("library-close").onclick = () => dialog.close();
  $("library-back").onclick = () => dialog.classList.remove("show-detail");
  $("library-reset").onclick = () => buildFields();
  $("library-copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(preview.textContent);
      $("library-copy").textContent = "已复制";
    } catch {
      window.getSelection().selectAllChildren(preview);
      $("library-copy").textContent = "已选中，请复制";
    }
  };
  dialog.onclose = () => {
    if (dialog.open) return;
    target = readValue = plan = validate = null;
    used.clear();
    controls.replaceChildren();
    preview.textContent = "";
    $("library-used").replaceChildren();
  };
  action.onclick = () => apply(plan);
  controls.oninput = update;
  search.oninput = scope.onchange = category.onchange = $("unused").onchange = () => filter();
  search.onkeydown = (event) => {
    if (event.isComposing || !results.children.length) return;
    const buttons = Array.from(results.children);
    const i = buttons.findIndex((el) => el.dataset.id === selected.id);
    if (event.key === "Enter") {
      buttons[i].click();
      controls.querySelector("input").focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = buttons[(i + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length];
      select(catalog.find((item) => item.id === next.dataset.id));
      next.scrollIntoView({ block: "nearest" });
    }
  };
  addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      open();
    }
  });
}
