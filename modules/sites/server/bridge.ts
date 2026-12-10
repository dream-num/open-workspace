import { CELL_INPUT_TYPES } from "@open-workspace/sites-contracts";

/*
 * The script every page of a Site is served with, from the Site's origin (docs/design/sites.md, section 4). It is the
 * page's half of the bridge: it asks the workspace's page around the frame, by `postMessage` to that origin alone, and
 * takes answers only from it. It holds nothing secret: what it can ask is what the workspace's page answers for this
 * Site and this visitor, each request checked again on the server. It sets the Site's theme as CSS custom properties,
 * for the company home also its header's colors and logo, and gives the page `window.workspace`.
 *
 * Bound to sheets (S2), a page declares its components and this script draws them: `data-workspace-list="<binding>"`
 * is a read-only list with paging and sorting, `<form data-workspace-form="<binding>">` adds one record, and
 * `data-workspace-download="<binding>"` on a button downloads the list. A page may also ask itself, through
 * `window.workspace.bindings`. Either way a request names a binding and fields of it, nothing of the sheet. What comes
 * from a sheet is put into the page as text, never as markup, since other people wrote it.
 *
 * Live (S3): the script asks the workspace's page for `binding.live` and keeps that request's port, on which it is told
 * when the workbook behind a binding changed and when what the visitor may do with a binding changed. A list reads its
 * records again on the first, as the visitor, through the same request as before; every component follows the second,
 * so data leaves the page the moment reading ends. A change is told once whoever made it, the page itself included,
 * and only reading follows it, so nothing a page does on a notice causes another. Where the workspace's page offers no
 * live values, the script asks every few seconds instead, as S2 did. A form declared with `data-workspace-try` also
 * shows what the record would be, the sheet's formulas worked out over the values typed, before anything is saved.
 *
 * Plain JavaScript, as it runs in whatever the page is; written once here and served as it is.
 */
export const bridgeScript = String.raw`(() => {
  "use strict";
  const script = document.currentScript;
  const site = script ? script.dataset.site : undefined;
  const host = script ? script.dataset.host : undefined;
  const BRIDGE = "open-workspace.sites/1";
  const ACTIONS = ["site.info", "binding.list", "binding.query", "binding.append", "binding.export", "binding.check", "binding.try", "binding.live", "binding.cell.read", "binding.cell.write"];
  const RECHECK = 4000;
  const ticket = window.location.pathname.split("/")[2];
  const pickPage = script?.dataset.pickPage;
  if (pickPage) {
    const path = pickPage;
    const selector = "[data-ow-site-part]";
    const partOf = target => target instanceof Element ? target.closest(selector) : null;
    let hovered, selected;
    const hover = event => {
      hovered?.removeAttribute("data-ow-hover");
      hovered = partOf(event.target);
      hovered?.setAttribute("data-ow-hover", "");
    };
    const pick = event => {
      const part = partOf(event.target);
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!part) return;
      selected?.removeAttribute("data-ow-selected");
      selected = part;
      part.setAttribute("data-ow-selected", "");
      window.parent.postMessage({ bridge: BRIDGE, action: "part.pick", site, ticket, path, start: Number(part.dataset.owSitePart) }, host);
    };
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "[data-ow-site-part]{cursor:crosshair!important} [data-ow-hover]{outline:2px dashed #0b57d0!important;outline-offset:-2px} [data-ow-selected]{outline:3px solid #0b57d0!important;outline-offset:-3px;background-color:rgba(11,87,208,.08)!important}";
      document.head.append(style);
      // Native disabled controls swallow clicks and cannot receive focus. The inspection frame only selects them.
      for (const part of document.querySelectorAll(selector)) {
        if ("disabled" in part && part.disabled) part.disabled = false;
        if (!part.hasAttribute("tabindex")) part.tabIndex = 0;
      }
    });
    window.addEventListener("mouseover", hover, true);
    window.addEventListener("mouseout", event => { if (!event.relatedTarget) hovered?.removeAttribute("data-ow-hover"); }, true);
    window.addEventListener("focusin", hover, true);
    window.addEventListener("click", pick, true);
    window.addEventListener("beforeinput", event => event.preventDefault(), true);
    window.addEventListener("submit", event => event.preventDefault(), true);
    window.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") pick(event);
      if (event.key === "Escape") window.parent.postMessage({ bridge: BRIDGE, action: "part.cancel", site, ticket }, host);
    }, true);
  }
  const refusal = (code, message) => Object.assign(new Error(message), { code });
  function request(action, input) {
    if (window.parent === window || !host || !site || !ticket) return Promise.reject(refusal("unavailable", "Open the Site from the workspace."));
    if (ACTIONS.indexOf(action) < 0) return Promise.reject(refusal("unsupported", "This action is unavailable."));
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    return new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      const timeout = setTimeout(() => { channel.port1.close(); reject(refusal("unavailable", "The workspace did not answer.")); }, 30000);
      channel.port1.onmessage = ({ data }) => {
        if (!data || data.bridge !== BRIDGE || data.id !== id) return;
        clearTimeout(timeout);
        channel.port1.close();
        if (data.ok) resolve(data.output);
        else reject(refusal(data.error && data.error.code || "forbidden", data.error && data.error.message || "The workspace refused."));
      };
      window.parent.postMessage({ bridge: BRIDGE, id, action, site, ticket, input }, host, [channel.port2]);
    });
  }
  const ready = document.readyState === "loading"
    ? new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true })) : Promise.resolve();
  const info = ready.then(() => request("site.info", {
    managedNavigation: Boolean(document.querySelector('meta[name="workspace-navigation"][content="managed"]')),
  }));
  // One id for a record, kept until the workspace has saved it: a retry sends the same one, so the record is added once.
  const newSubmission = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => ("0" + byte.toString(16)).slice(-2)).join("");
  let described;
  const describe = () => described || (described = request("binding.list").catch((error) => { described = undefined; throw error; }));

  // The live notices of the workspace's page, on the one port it keeps for this page (S3).
  const listeners = new Set();
  let live;
  function openLive() {
    if (live) return live;
    live = new Promise((resolve) => {
      if (window.parent === window || !host || !site || !ticket) return resolve(false);
      const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
      const channel = new MessageChannel();
      let answered = false;
      const timeout = setTimeout(() => { if (!answered) { answered = true; channel.port1.close(); resolve(false); } }, 10000);
      channel.port1.onmessage = ({ data }) => {
        if (!data || data.bridge !== BRIDGE) return;
        if (!answered) {
          if (data.id !== id) return;
          answered = true;
          clearTimeout(timeout);
          if (!data.ok) { channel.port1.close(); return resolve(false); }
          return resolve(true);
        }
        if (data.notice !== "binding.changed" && data.notice !== "binding.access") return;
        const notice = { type: data.notice === "binding.changed" ? "changed" : "access", binding: data.binding, name: data.name, access: data.access };
        listeners.forEach((listener) => { if (listener.binding === notice.binding || listener.binding === notice.name) listener.handle(notice); });
        document.dispatchEvent(new CustomEvent("workspace:binding", { detail: notice }));
      };
      window.parent.postMessage({ bridge: BRIDGE, id, action: "binding.live", site, ticket }, host, [channel.port2]);
    });
    return live;
  }
  /** Calls handle with each notice about a binding, by its name or id: { type: "changed" } or { type: "access", access }. */
  function listen(binding, handle) {
    const listener = { binding, handle };
    listeners.add(listener);
    openLive();
    return () => listeners.delete(listener);
  }

  const bindings = Object.freeze({
    list: () => describe().then((found) => found.bindings),
    query: (binding, query) => request("binding.query", Object.assign({}, query, { binding })),
    append: (binding, values, submission) => request("binding.append", { binding, values, submission: submission || newSubmission() }),
    try: (binding, values) => request("binding.try", { binding, values: values || {} }),
    download: (binding, query) => request("binding.export", Object.assign({}, query, { binding })),
    check: (binding) => request("binding.check", { binding }),
    watch: (binding, handle) => listen(binding, handle),
  });
  const api = Object.freeze({ site, request, info: () => request("site.info"), bindings });
  Object.defineProperty(window, "workspace", { value: api });

  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const shown = (value) => value === null || value === undefined ? "" : value === true ? "\u2713" : value === false ? "\u2013" : String(value);
  // A value as the page's language writes it (G8, GLB-042): a number or a plain date by its type, the rest as text. The
  // value itself stays on the cell, in data-value, and nothing is ever read back from what is shown.
  const language = () => document.documentElement.lang || undefined;
  function display(value, type) {
    try {
      if (type === "number" && typeof value === "number") return new Intl.NumberFormat(language()).format(value);
      if (type === "date" && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return new Intl.DateTimeFormat(language(), { dateStyle: "medium", timeZone: "UTC" }).format(new Date(value + "T00:00:00Z"));
      }
    } catch (error) { /* a language the browser does not know shows the value as it is */ }
    return shown(value);
  }
  const fill = (template, values) => String(template).replace(/\{(\w+)\}/g, (whole, key) => key in values ? values[key] : whole);
  function message(host, text, kind) {
    host.replaceChildren(make("p", "workspace-message workspace-" + kind, text));
    host.setAttribute("data-workspace-state", kind);
  }
  /**
   * Tells a component while the page stays open when the visitor's access to a binding changes, and when its workbook
   * changed. Live, the workspace's page says both; without it, access is asked every few seconds, as S2 did.
   */
  function watch(name, onChange, onData) {
    listen(name, (notice) => {
      if (notice.type === "access" && notice.access) onChange(notice.access);
      else if (notice.type === "changed" && onData) onData();
    });
    openLive().then((isLive) => {
      if (isLive) return;
      let last;
      const ask = () => {
        if (document.visibilityState === "hidden") return;
        bindings.check(name).then((access) => {
          const now = JSON.stringify([access.read, access.append, access.download, access.writeCell]);
          if (last !== undefined && last !== now) onChange(access);
          last = now;
        }, () => undefined);
      };
      ask();
      setInterval(ask, RECHECK);
      document.addEventListener("visibilitychange", ask);
    });
  }

  function drawList(host, view, texts) {
    const name = view.name;
    const wanted = (host.getAttribute("data-fields") || "").split(",").map((part) => part.trim()).filter(Boolean);
    const size = Math.min(Math.max(Number(host.getAttribute("data-page-size")) || 20, 1), 200);
    const state = { page: 1, sort: undefined };
    function load() {
      const query = { page: state.page, pageSize: size };
      if (wanted.length) query.fields = wanted;
      if (state.sort) query.sort = state.sort;
      host.setAttribute("aria-busy", "true");
      bindings.query(name, query).then((found) => {
        host.removeAttribute("aria-busy");
        host.setAttribute("data-workspace-state", "ready");
        const table = make("table", "workspace-list");
        const head = table.createTHead().insertRow();
        found.fields.forEach((field) => {
          const cell = make("th");
          cell.scope = "col";
          const sorted = state.sort && state.sort.field === field.header ? state.sort.direction : undefined;
          if (sorted) cell.setAttribute("aria-sort", sorted);
          const button = make("button", "workspace-sort");
          button.append(make("bdi", "", field.header));
          button.type = "button";
          button.addEventListener("click", () => {
            state.sort = { field: field.header, direction: sorted === "ascending" ? "descending" : "ascending" };
            state.page = 1;
            load();
          });
          cell.append(button);
          head.append(cell);
        });
        const body = table.createTBody();
        found.records.forEach((record) => {
          const row = body.insertRow();
          found.fields.forEach((field) => {
            const cell = row.insertCell();
            const value = record[field.header];
            const text = display(value, field.type);
            if (typeof value === "string" && field.type !== "date") cell.append(make("bdi", "", text));
            else cell.textContent = text;
            if (value !== null && value !== undefined) cell.dataset.value = String(value);
          });
        });
        const parts = [table];
        if (!found.records.length) parts.push(make("p", "workspace-message workspace-empty", texts.empty));
        const pages = Math.max(1, Math.ceil(found.total / found.pageSize));
        const foot = make("div", "workspace-pages");
        const previous = make("button", "", texts.previous), next = make("button", "", texts.next);
        previous.type = next.type = "button";
        previous.disabled = found.page <= 1;
        next.disabled = found.page >= pages;
        previous.addEventListener("click", () => { state.page = found.page - 1; load(); });
        next.addEventListener("click", () => { state.page = found.page + 1; load(); });
        const from = found.total ? (found.page - 1) * found.pageSize + 1 : 0;
        foot.append(previous, make("span", "", fill(texts.range, { from, to: from ? from + found.records.length - 1 : 0, total: found.total })), next);
        parts.push(foot);
        host.replaceChildren(...parts);
      }, (error) => {
        host.removeAttribute("aria-busy");
        // A refusal for a field the binding does not show is the page's own mistake, and says so in the server's words.
        const noAccess = error.code === "forbidden" && !/not a field/.test(error.message);
        message(host, noAccess ? texts.noAccess : error.code === "precondition_failed" || error.code === "unavailable" || error.code === "not_found" ? texts.unavailable : error.message, noAccess ? "no-access" : "unavailable");
      });
    }
    if (view.access.read) load(); else message(host, texts.noAccess, "no-access");
    // Access taken away takes the records off the page; access given shows them; a changed workbook is read again.
    watch(name, (access) => { if (access.read) load(); else message(host, texts.noAccess, "no-access"); },
      () => { if (host.getAttribute("data-workspace-state") === "ready") load(); });
    host.addEventListener("workspace:refresh", () => { if (host.getAttribute("data-workspace-state") === "ready") load(); });
  }

  function drawForm(form, view, texts) {
    const name = view.name;
    const writable = view.fields.filter((field) => field.writable);
    if (!form.querySelector("[name]")) {
      writable.forEach((field) => {
        const label = make("label", "workspace-field");
        label.append(make("span", "", field.header + (field.required ? " *" : "")));
        let control;
        if (field.type === "choice") {
          control = make("select");
          control.append(make("option", "", ""));
          (field.choices || []).forEach((choice) => { const option = make("option", "", choice); option.value = choice; control.append(option); });
        } else {
          control = make("input");
          control.type = field.type === "number" ? "number" : field.type === "date" ? "date" : field.type === "boolean" ? "checkbox" : "text";
          if (field.type === "number") control.step = "any";
        }
        control.name = field.header;
        if (field.required && field.type !== "boolean") control.required = true;
        label.append(control);
        form.append(label);
      });
      const send = make("button", "workspace-submit", texts.submit);
      send.type = "submit";
      form.append(send);
    }
    let status = form.querySelector("[data-workspace-status]");
    if (!status) { status = make("p", "workspace-message"); status.setAttribute("data-workspace-status", ""); form.append(status); }
    status.setAttribute("role", "status");
    const say = (text, kind) => { status.textContent = text; form.setAttribute("data-workspace-state", kind); };
    const controls = () => Array.from(form.querySelectorAll("input, select, textarea, button"));
    // What the record would be, worked out by the sheet and not saved, for a form that asks for it (S3).
    const trying = form.hasAttribute("data-workspace-try");
    let canAppend = false;
    const allow = (access) => {
      canAppend = access.append;
      // Someone who may read the sheet and not add to it may still type values to try them; nothing sends them.
      controls().forEach((control) => {
        const sends = control.tagName === "BUTTON" || control.type === "submit";
        control.disabled = !access.append && !(trying && access.read && !sends);
      });
      if (access.append) say("", "ready"); else say(access.read ? texts.cannotSubmit : texts.noAccess, "no-access");
    };
    allow(view.access);
    let preview = form.querySelector("[data-workspace-preview]");
    if (trying && !preview) {
      preview = make("div", "workspace-preview");
      preview.setAttribute("data-workspace-preview", "");
      form.insertBefore(preview, status);
    }
    if (preview) preview.setAttribute("aria-live", "polite");
    const shownFields = view.fields.filter((field) => field.visible);
    let tryTimer;
    let tried = 0;
    const formValues = () => {
      const values = {};
      writable.forEach((field) => {
        const control = form.elements.namedItem(field.header);
        if (!control) return;
        if (field.type === "boolean") values[field.header] = Boolean(control.checked);
        else if (control.value !== "") values[field.header] = field.type === "number" ? Number(control.value) : control.value;
      });
      return values;
    };
    const tryNow = () => {
      if (!trying) return;
      const values = formValues();
      if (!Object.keys(values).some((header) => values[header] !== false)) { preview.replaceChildren(); preview.removeAttribute("data-workspace-state"); return; }
      const asked = ++tried;
      preview.setAttribute("data-workspace-state", "trying");
      preview.replaceChildren(make("p", "workspace-message", texts.trying));
      bindings.try(name, values).then((found) => {
        if (asked !== tried) return;
        const list = make("dl", "workspace-tried");
        shownFields.forEach((field) => { list.append(make("dt", "", field.header), make("dd", "", shown(found.record[field.header]))); });
        preview.setAttribute("data-workspace-state", "unsaved");
        preview.replaceChildren(make("p", "workspace-message workspace-unsaved", texts.unsaved), list);
      }, (error) => {
        if (asked !== tried) return;
        preview.setAttribute("data-workspace-state", "failed");
        preview.replaceChildren(make("p", "workspace-message", error.code === "forbidden" && !/field|server/.test(error.message) ? texts.noAccess : error.message));
      });
    };
    const tryLater = () => { if (!trying) return; clearTimeout(tryTimer); tryTimer = setTimeout(tryNow, 500); };
    form.addEventListener("input", tryLater);
    form.addEventListener("change", tryLater);
    // A change of the workbook may change what the sheet works out: the values typed are tried again.
    watch(name, allow, tryLater);
    let submission = newSubmission();
    let busy = false;
    const submit = () => {
      if (busy || !canAppend || !form.reportValidity()) return;
      busy = true;
      const values = formValues();
      say(texts.sending, "sending");
      const sending = controls();
      sending.forEach((control) => { control.disabled = true; });
      bindings.append(name, values, submission).then((saved) => {
        // Only a record the workspace has saved takes a new id; anything else is sent again as the same record.
        submission = newSubmission();
        form.reset();
        if (preview) { tried++; preview.replaceChildren(); preview.removeAttribute("data-workspace-state"); }
        sending.forEach((control) => { control.disabled = false; });
        busy = false;
        say(texts.submitted, "saved");
        form.dispatchEvent(new CustomEvent("workspace:submitted", { bubbles: true, detail: saved }));
        // Live, the workbook's change reaches the lists as anyone's does, once; without it they are asked to read again.
        openLive().then((isLive) => {
          if (!isLive) document.querySelectorAll("[data-workspace-list]").forEach((list) => list.dispatchEvent(new CustomEvent("workspace:refresh")));
        });
      }, (error) => {
        sending.forEach((control) => { control.disabled = false; });
        busy = false;
        say(error.code === "forbidden" && !/field|server/.test(error.message) ? texts.cannotSubmit : error.message, "failed");
      });
    };
    // A Site's page is sandboxed without forms, so the browser submits none and never tells of one. What a person
    // does to send a form is listened for instead: pressing a button that submits, or Enter in a field of one line.
    form.addEventListener("click", (event) => {
      const control = event.target instanceof Element ? event.target.closest("button, input[type=submit]") : null;
      if (!control || !form.contains(control) || control.disabled) return;
      if (control.tagName === "BUTTON" && (control.getAttribute("type") || "submit").toLowerCase() !== "submit") return;
      event.preventDefault();
      submit();
    });
    form.addEventListener("keydown", (event) => {
      const field = event.target;
      if (event.key !== "Enter" || event.isComposing || !(field instanceof HTMLInputElement)) return;
      if (["checkbox", "radio", "button", "submit", "reset", "file"].indexOf(field.type) >= 0) return;
      event.preventDefault();
      submit();
    });
    // Where a page is shown without that sandbox the form is submitted as any form is.
    form.addEventListener("submit", (event) => { event.preventDefault(); submit(); });
  }

  function drawCell(element, texts) {
    const model = element.hasAttribute("data-univer-cell-model");
    const reference = element.getAttribute(model ? "data-univer-cell-model" : "data-univer-cell-text");
    const control = model && (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement && !element.multiple ||
      element instanceof HTMLInputElement && ${JSON.stringify(CELL_INPUT_TYPES)}.includes((element.getAttribute("type") || "text").toLowerCase()));
    if (model && !control) { message(element, texts.unavailable, "unavailable"); return; }
    const authoredDisabled = control && (element.disabled || element.hasAttribute("readonly"));
    let writable = false, saving = false, dirty = false, sequence = 0, watched, saved;
    const status = control ? make("span", "workspace-message") : null;
    if (status) { status.setAttribute("role", "status"); element.after(status); element.disabled = !pickPage; }
    function displayValue(value) {
      if (!control) element.textContent = value === null ? "" : String(value);
      else if (element.type === "checkbox") element.checked = value === true;
      else element.value = value === null ? "" : String(value);
    }
    function refuse(why) {
      saved = undefined;
      writable = false;
      dirty = false;
      if (control) element.disabled = !pickPage;
      displayValue(null);
      if (status) status.textContent = why;
      else message(element, why, "unavailable");
    }
    async function refresh() {
      const current = ++sequence;
      try {
        const result = await request("binding.cell.read", { binding: reference });
        if (current !== sequence) return;
        if (!watched) {
          watched = result.binding;
          watch(watched, (access) => {
            if (!access.read) { ++sequence; refuse(texts.noAccess); }
            else { if (control && !access.writeCell) { dirty = false; element.disabled = true; } void refresh(); }
          }, refresh);
        }
        if (!result.readable) { refuse(texts.noAccess); return; }
        if (saved === undefined && status) status.textContent = "";
        writable = result.writable && !authoredDisabled;
        if (!writable) dirty = false;
        if (!dirty && !saving) { saved = result.value; displayValue(saved); }
        if (control) element.disabled = !pickPage && (!writable || saving);
      } catch (error) { if (current === sequence) refuse(error.message); }
    }
    if (control && !pickPage) {
      element.addEventListener("input", () => { if (writable) dirty = true; });
      element.addEventListener("change", async () => {
        if (!writable || saving) return;
        const numeric = element.type === "number" || element.type === "range";
        const value = element.type === "checkbox" ? element.checked : numeric ? (element.value === "" ? null : element.valueAsNumber) : element.value;
        if (numeric && value !== null && !Number.isFinite(value)) return;
        saving = true;
        element.disabled = true;
        status.textContent = texts.sending;
        try {
          await request("binding.cell.write", { binding: reference, expected: saved, value });
          status.textContent = "";
        } catch (error) { status.textContent = error.message; }
        finally { saving = false; dirty = false; await refresh(); }
      });
    }
    void refresh();
  }

  function drawDownload(button, view, texts) {
    const name = view.name;
    const allow = (access) => {
      button.disabled = !access.download;
      button.title = access.download ? texts.downloadAll : texts.cannotDownload;
    };
    allow(view.access);
    watch(name, allow);
    if (!button.textContent.trim()) button.textContent = texts.download;
    button.addEventListener("click", () => {
      // The workspace's page saves the file, after the server checked the download on its own.
      bindings.download(name).then((done) => { button.title = fill(texts.downloaded, { records: done.records }); }, () => { button.disabled = true; button.title = texts.cannotDownload; });
    });
  }

  ready.then(() => {
    const declared = document.querySelectorAll("[data-workspace-list], [data-workspace-form], [data-workspace-download], [data-univer-cell-text], [data-univer-cell-model]");
    if (!declared.length) return;
    describe().then((found) => {
      const texts = found.texts || {};
      declared.forEach((element) => {
        if (element.hasAttribute("data-univer-cell-text") || element.hasAttribute("data-univer-cell-model")) { drawCell(element, texts); return; }
        const kind = element.hasAttribute("data-workspace-list") ? "list" : element.hasAttribute("data-workspace-form") ? "form" : "download";
        const name = element.getAttribute("data-workspace-" + kind);
        const view = found.bindings.filter((binding) => binding.name === name || binding.id === name)[0];
        // A page that declares a binding the Site does not have shows it as unavailable, never as empty data.
        if (!view || (kind === "list" && view.operations.indexOf("list") < 0) || (kind === "form" && view.operations.indexOf("append") < 0)) {
          if (kind === "download") { element.disabled = true; element.title = texts.unavailable || ""; } else message(element, texts.unavailable || "Unavailable", "unavailable");
          return;
        }
        if (kind === "list") drawList(element, view, texts);
        else if (kind === "form") drawForm(element, view, texts);
        else drawDownload(element, view, texts);
      });
    }, (error) => {
      declared.forEach((element) => { if (element.tagName !== "BUTTON") message(element, error.message, "unavailable"); });
    });
  });
  info.then((found) => {
    const theme = found && found.theme;
    if (theme) {
      const style = document.documentElement.style;
      style.setProperty("--ow-site-primary", theme.primary);
      style.setProperty("--ow-site-surface", theme.surface);
      style.setProperty("--ow-site-text", theme.text);
      style.setProperty("--ow-site-font", theme.font);
    }
    // The company home's own colors and logo, as Admin keeps them, for a page that wants to match its header.
    const home = found && found.home;
    if (home) {
      const style = document.documentElement.style;
      if (home.theme && home.theme.primary) style.setProperty("--ow-home-primary", home.theme.primary);
      if (home.theme && home.theme.surface) style.setProperty("--ow-home-surface", home.theme.surface);
      if (home.logo) style.setProperty("--ow-home-logo", "url(\"" + home.logo + "\")");
    }
    document.dispatchEvent(new CustomEvent("workspace:ready", { detail: found }));
  }, () => undefined);
})();
`;
