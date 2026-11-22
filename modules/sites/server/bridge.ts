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
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin !== host) return;
    const answer = event.data;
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
})();
`;
