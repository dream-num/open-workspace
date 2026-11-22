/*
 * The script every page of a Site is served with, from the Site's origin (docs/design/sites.md, section 4). It is the
 * page's half of the bridge: it asks the workspace's page around the frame, by `postMessage` to that origin alone, and
 * takes answers only from it. It holds nothing secret: what it can ask is what the workspace's page answers for this
 * Site and this visitor, each request checked again on the server. It sets the Site's theme as CSS custom properties,
 * and gives the page `window.workspace`.
 *
 * Plain JavaScript, as it runs in whatever the page is; written once here and served as it is.
 */
export const bridgeScript = String.raw`(() => {
  "use strict";
  const script = document.currentScript;
  const site = script ? script.dataset.site : undefined;
  const host = script ? script.dataset.host : undefined;
  const BRIDGE = "open-workspace.sites/1";
  const pending = new Map();
  let counter = 0;
  const refusal = (code, message) => Object.assign(new Error(message), { code });
  // Lists that show a binding, read again when the workspace says its data or the visitor's access changed (S3).
  const renderers = new Map();
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin !== host) return;
    const answer = event.data;
    if (answer && answer.bridge === BRIDGE && answer.event === "binding.changed") {
      for (const render of renderers.get(answer.binding) || []) render();
      return;
    }
    if (!answer || answer.bridge !== BRIDGE || !pending.has(answer.id)) return;
    const { resolve, reject } = pending.get(answer.id);
    pending.delete(answer.id);
    if (answer.ok) resolve(answer.output);
    else reject(refusal(answer.error && answer.error.code || "forbidden", answer.error && answer.error.message || "The workspace refused."));
  });
  function request(action, input) {
    if (window.parent === window || !host || !site) return Promise.reject(refusal("unavailable", "This page is shown outside the workspace. Open the Site from the workspace."));
    const id = "r" + (++counter) + "-" + Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ bridge: BRIDGE, id, action, site, input }, host);
      setTimeout(() => { if (pending.delete(id)) reject(refusal("unavailable", "The workspace did not answer.")); }, 30000);
    });
  }
  const binding = Object.freeze({
    query: (id, options) => request("binding.query", Object.assign({ binding: id }, options || {})),
    append: (id, values, submission) => request("binding.mutate", { binding: id, operation: "append", values, submission: submission || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()) }),
    update: (id, row, expected, values) => request("binding.mutate", { binding: id, operation: "update", row, expected, values }),
    try: (id, changes) => request("binding.try", { binding: id, changes }),
    export: (id, options) => request("binding.export", Object.assign({ binding: id }, options || {})),
  });
  const info = request("site.info");
  const api = Object.freeze({ site, request, info: () => info, binding });
  Object.defineProperty(window, "workspace", { value: api });
  info.then((found) => {
    const theme = found && found.theme;
    if (theme) {
      const style = document.documentElement.style;
      style.setProperty("--ow-site-primary", theme.primary);
      style.setProperty("--ow-site-surface", theme.surface);
      style.setProperty("--ow-site-text", theme.text);
      style.setProperty("--ow-site-font", theme.font);
    }
    document.dispatchEvent(new CustomEvent("workspace:ready", { detail: found }));
  }, () => undefined);

  // Bound components (S2): a list of a binding's records, <div data-ow-list="Equipment">, and a form that adds one
  // record, <form data-ow-form="Requests">. Both ask the workspace through the bridge, as the visitor; what they may not
  // see or do, they say. Their words can be changed with data-ow-label-* attributes.
  const make = (tag, attributes, children) => {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes || {})) {
      if (name === "text") element.textContent = value;
      else if (name.startsWith("on")) element.addEventListener(name.slice(2), value);
      else if (value !== undefined && value !== false) element.setAttribute(name, value === true ? "" : value);
    }
    for (const child of children || []) element.append(child);
    return element;
  };
  const label = (element, name, fallback) => element.dataset["owLabel" + name] || fallback;
  const style = make("style", { text: [
    ".ow-list{font:inherit;color:inherit}.ow-list table{border-collapse:collapse;width:100%}.ow-list th,.ow-list td{padding:8px 12px;border-bottom:1px solid #dadce0;text-align:left}",
    ".ow-list th button{border:0;background:none;font:inherit;font-weight:600;cursor:pointer;padding:0;color:inherit}.ow-list-tools,.ow-list-pager{display:flex;gap:8px;align-items:center;margin:8px 0}",
    ".ow-list-tools input{flex:1;max-width:280px;padding:6px 10px;border:1px solid #c4c7c5;border-radius:4px;font:inherit}.ow-list button.ow-action,.ow-form button{padding:8px 16px;border:0;border-radius:4px;background:var(--ow-site-primary,#1a73e8);color:#fff;font:inherit;cursor:pointer}",
    ".ow-list button:disabled{opacity:.5;cursor:default}.ow-message{padding:12px 16px;border-radius:8px;background:#f1f3f4;color:#3c4043}",
    ".ow-form label{display:block;margin:12px 0 4px;font-weight:500}.ow-form input,.ow-form select{width:100%;max-width:420px;padding:8px 10px;border:1px solid #c4c7c5;border-radius:4px;font:inherit}",
    ".ow-form input[type=checkbox]{width:auto}.ow-form [role=status]{margin-top:12px}",
    ".ow-list td input{width:100%;min-width:60px;padding:4px 6px;border:1px solid transparent;border-radius:4px;font:inherit;background:transparent}.ow-list td input:hover,.ow-list td input:focus{border-color:#c4c7c5;background:#fff}",
    ".ow-trial{padding:8px 12px;border-radius:8px;background:#fef7e0;color:#3c2a00;display:flex;gap:12px;align-items:center}.ow-trial button{border:0;background:none;color:inherit;text-decoration:underline;cursor:pointer;font:inherit}",
  ].join("") });
  document.head.append(style);

  function mountList(element) {
    const name = element.dataset.owList;
    const fields = element.dataset.owFields ? element.dataset.owFields.split(",").map((field) => field.trim()).filter(Boolean) : undefined;
    const pageSize = Number(element.dataset.owPageSize) || 10;
    const state = { page: 1, sort: undefined, filter: "", trial: [] };
    element.classList.add("ow-list");
    renderers.set(name, [...(renderers.get(name) || []), () => render()]);
    async function render() {
      element.setAttribute("aria-busy", "true");
      let answer;
      try {
        const filterField = element.dataset.owFilter || (fields && fields[0]);
        answer = await binding.query(name, {
          ...(fields ? { fields } : {}), page: state.page, pageSize, ...(state.sort ? { sort: state.sort } : {}),
          ...(state.filter ? { filters: [{ field: filterField || state.filterField, contains: state.filter }] } : {}),
        });
        state.filterField = state.filterField || (answer.fields[0] && answer.fields[0].header);
        // Values being tried are shown worked out by the spreadsheet, and said not to be saved.
        if (state.trial.length) {
          const tried = await binding.try(name, state.trial);
          const byRow = new Map(tried.rows.map((row, at) => [row, tried.records[at]]));
          answer.records = answer.rows.map((row, at) => Object.assign({}, answer.records[at], byRow.get(row) || {}));
        }
      } catch (error) {
        element.dataset.owState = error.code === "precondition_failed" || error.code === "not_found" || error.code === "not_enabled" ? "unavailable" : "refused";
        element.replaceChildren(make("p", { class: "ow-message", role: "alert", text: element.dataset.owState === "unavailable" ? label(element, "Unavailable", "This list is unavailable.") + " " + error.message : error.message }));
        element.removeAttribute("aria-busy");
        return;
      }
      element.dataset.owState = "ready";
      const search = make("input", { type: "search", placeholder: label(element, "Filter", "Filter"), "aria-label": label(element, "Filter", "Filter"), value: state.filter,
        onchange: (event) => { state.filter = event.target.value; state.page = 1; render(); } });
      const tools = make("div", { class: "ow-list-tools" }, [search]);
      if (answer.download) {
        tools.append(make("button", { type: "button", class: "ow-action", text: label(element, "Download", "Download CSV"), onclick: async () => {
          try {
            const file = await binding.export(name, state.filter ? { filters: [{ field: state.filterField, contains: state.filter }] } : {});
            const link = make("a", { href: URL.createObjectURL(new Blob([file.content], { type: file.mediaType })), download: file.name });
            document.body.append(link); link.click(); link.remove();
          } catch (error) { tools.append(make("span", { class: "ow-message", role: "alert", text: error.message })); }
        } }));
      }
      const head = make("tr", {}, answer.fields.map((field) => make("th", { scope: "col", "aria-sort": state.sort && state.sort.field === field.header ? (state.sort.direction === "desc" ? "descending" : "ascending") : undefined }, [
        make("button", { type: "button", text: field.header, onclick: () => {
          state.sort = { field: field.header, direction: state.sort && state.sort.field === field.header && state.sort.direction === "asc" ? "desc" : "asc" };
          render();
        } }),
      ])));
      const shown = (value) => value === null || value === undefined ? "" : String(value);
      const cell = (record, field, at) => {
        if (!answer.update || !field.writable) return make("td", { text: shown(record[field.header]) });
        // A writable field is changed in place: saved as the visitor's change where they may edit the spreadsheet, tried otherwise.
        const row = answer.rows[at];
        const input = make("input", { value: shown(record[field.header]), "aria-label": field.header + " " + (at + 1) });
        input.addEventListener("change", async () => {
          const values = {}; values[field.header] = input.value;
          if (!state.trial.length) {
            try {
              await binding.update(name, row, Object.fromEntries(answer.fields.map((each) => [each.header, record[each.header]])), values);
              element.dataset.owSaved = String(Date.now());
              return render();
            } catch (error) {
              if (error.code !== "forbidden" || element.dataset.owTry === "off") {
                element.prepend(make("p", { class: "ow-message", role: "alert", text: error.message }));
                return setTimeout(render, 1500);
              }
            }
          }
          state.trial = state.trial.filter((change) => change.row !== row || !(field.header in change.values)).concat([{ row, values }]);
          render();
        });
        return make("td", {}, [input]);
      };
      const rows = answer.records.map((record, at) => make("tr", {}, answer.fields.map((field) => cell(record, field, at))));
      const first = answer.total ? (answer.page - 1) * answer.pageSize + 1 : 0;
      const last = Math.min(answer.total, answer.page * answer.pageSize);
      const pager = make("div", { class: "ow-list-pager" }, [
        make("span", { text: first + "–" + last + " " + label(element, "Of", "of") + " " + answer.total }),
        make("button", { type: "button", text: label(element, "Previous", "Previous"), disabled: answer.page <= 1, onclick: () => { state.page--; render(); } }),
        make("button", { type: "button", text: label(element, "Next", "Next"), disabled: last >= answer.total, onclick: () => { state.page++; render(); } }),
      ]);
      const trial = state.trial.length ? [make("p", { class: "ow-trial", role: "status" }, [
        make("span", { text: label(element, "Trial", "Trying values: not saved.") }),
        make("button", { type: "button", text: label(element, "Discard", "Discard"), onclick: () => { state.trial = []; render(); } }),
      ])] : [];
      element.dataset.owTrial = state.trial.length ? "on" : "off";
      element.replaceChildren(tools, ...trial, make("table", {}, [make("thead", {}, [head]), make("tbody", {}, rows)]), pager);
      element.removeAttribute("aria-busy");
    }
    render();
  }

  async function mountForm(form) {
    const name = form.dataset.owForm;
    form.classList.add("ow-form");
    let status = form.querySelector("[data-ow-status]");
    if (!status) { status = make("p", { role: "status" }); form.append(status); }
    let described;
    try { described = await request("binding.describe", { binding: name }); } catch (error) {
      form.dataset.owState = "unavailable";
      status.textContent = error.message;
      for (const control of form.elements) control.disabled = true;
      return;
    }
    const writable = described.fields.filter((field) => field.writable && !field.filledBy);
    if (!form.querySelector("[name]")) {
      for (const field of writable) {
        const id = "ow-" + name + "-" + field.header.replace(/[^A-Za-z0-9]+/g, "-");
        const control = field.type === "choice" ? make("select", { id, name: field.header, required: field.required }, [make("option", { value: "", text: "" }), ...field.choices.map((choice) => make("option", { value: choice, text: choice }))])
          : make("input", { id, name: field.header, required: field.required, type: field.type === "number" ? "number" : field.type === "date" ? "date" : field.type === "boolean" ? "checkbox" : "text" });
        form.insertBefore(make("label", { for: id, text: field.header }), status);
        form.insertBefore(control, status);
      }
      form.insertBefore(make("p", {}, [make("button", { type: "submit", text: label(form, "Submit", "Submit") })]), status);
    }
    form.dataset.owState = "ready";
    let submission;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      // One id for this submission, kept while it is tried again, so that it is added once.
      submission = submission || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
      const values = {};
      for (const field of writable) {
        const control = form.elements.namedItem(field.header);
        if (!control) continue;
        if (field.type === "boolean") values[field.header] = control.checked;
        else if (control.value !== "") values[field.header] = field.type === "number" ? Number(control.value) : control.value;
      }
      form.setAttribute("aria-busy", "true");
      try {
        await binding.append(name, values, submission);
        submission = undefined;
        form.reset();
        form.dataset.owState = "submitted";
        status.textContent = label(form, "Submitted", "Submitted. Thank you.");
      } catch (error) {
        if (error.code !== "unavailable") submission = undefined;
        form.dataset.owState = "refused";
        status.textContent = error.message;
      } finally { form.removeAttribute("aria-busy"); }
    });
  }

  const mount = () => {
    for (const element of document.querySelectorAll("[data-ow-list]")) mountList(element);
    for (const form of document.querySelectorAll("form[data-ow-form]")) mountForm(form);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount); else mount();
})();
`;
