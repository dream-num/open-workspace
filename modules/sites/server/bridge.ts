/*
 * The script every page of a Site is served with, from the Site's origin (docs/design/sites.md, section 4). It is the
 * page's half of the bridge: it asks the workspace's page around the frame, by `postMessage` to that origin alone, and
 * takes answers only from it. It holds nothing secret: what it can ask is what the workspace's page answers for this
 * Site and this visitor, each request checked again on the server. It sets the Site's theme as CSS custom properties,
 * for the company home also its header's colors and logo, and gives the page `window.workspace`.
 *
 * Plain JavaScript, as it runs in whatever the page is; written once here and served as it is.
 */
export const bridgeScript = String.raw`(() => {
  "use strict";
  const script = document.currentScript;
  const site = script ? script.dataset.site : undefined;
  const host = script ? script.dataset.host : undefined;
  const BRIDGE = "open-workspace.sites/1";
  const ticket = window.location.pathname.split("/")[2];
  const refusal = (code, message) => Object.assign(new Error(message), { code });
  function request(action, input) {
    if (window.parent === window || !host || !site || !ticket) return Promise.reject(refusal("unavailable", "Open the Site from the workspace."));
    if (action !== "site.info") return Promise.reject(refusal("unsupported", "This action is unavailable."));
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
  const api = Object.freeze({ site, request, info: () => request("site.info") });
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
