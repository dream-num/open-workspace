import type { LocaleTag } from "@open-workspace/core/localization";
import { fontFaceRules, fontStack, parseFontManifest, scriptOrder, scriptsIn, withFallbacks, type FontManifest, type ScriptCode } from "@open-workspace/intl/fonts";
import { TOKENS_CHANGED } from "./brand.ts";

/*
 * The fonts a page draws other scripts with (G5; GLB-043; docs/design/globalization.md, section 8).
 *
 * The interface pack names the fonts of the interface (`--ow-font-family-display`, `-body`, `-mono`), which hold
 * Latin and little else. A character they lack is drawn by whatever stands behind them in the stack, and that is
 * decided here: for the reader's language and for the scripts their content shows, the deployment's own fonts
 * first and the system's after, Han characters in the shapes of the reader's own language. The families are put
 * into the three stacks before their generic ones, on the root element, so every stylesheet that reads the tokens
 * follows without knowing.
 *
 * A deployment's fonts come from two places, and never from another origin:
 * - the application that builds the page registers the sets it bundles (`registerFonts`), files and all;
 * - a deployment names a manifest beside its page with `<meta name="workspace-fonts" content="fonts/manifest.json">`,
 *   which is fetched from the page's own origin and retried on reconnect after failure. Without a tag, no request is made.
 * Sets of scripts nobody has needed yet are not declared to the browser, so a set without `unicodeRange` is not
 * fetched for a page that shows no character of its script.
 */

const TOKENS = [["--ow-font-family-display", "sans"], ["--ow-font-family-body", "sans"], ["--ow-font-family-mono", "mono"]] as const;
const STYLE_ID = "ow-fonts";
export const FONTS_META = "workspace-fonts";

interface Registered { manifest: FontManifest; base: string }

const registered: Registered[] = [];
/** The scripts content has shown so far, beyond those of the reader's languages. */
const seen = new Set<ScriptCode>();
/** The pack's own stacks, read before anything was put into them. */
let packStacks: Map<string, string> | undefined;
let language: LocaleTag | undefined;
let pending: Promise<void> | undefined;
let manifestState: "loading" | "ready" | "unavailable" | undefined;
let onlineDuringLoad = false;
let scheduled = false;

const merged = (): FontManifest => ({ version: 1, sets: registered.flatMap(({ manifest }) => manifest.sets) });

/** The reader's languages: the interface's first, then the browser's, which say whose Han shapes to prefer. */
const languages = () => [...(language ? [language] : []), ...(typeof navigator === "undefined" ? [] : navigator.languages ?? [])];

function apply() {
  scheduled = false;
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!packStacks) {
    // Our own values are taken off first, so that what is read is the pack's and nothing is put in twice.
    for (const [token] of TOKENS) root.style.removeProperty(token);
    const computed = getComputedStyle(root);
    const read = new Map(TOKENS.map(([token]) => [token, computed.getPropertyValue(token).trim()]));
    // While developing, the pack's stylesheet can arrive after this script: the stacks are read again once it is in.
    if (read.get(TOKENS[0][0])) packStacks = read;
    else if (document.readyState !== "complete") window.addEventListener("load", schedule, { once: true });
  }
  const scripts = scriptOrder(languages(), [...seen]);
  root.dataset.fontScripts = scripts.join(" ");
  const manifest = merged();
  for (const [token, role] of TOKENS) {
    const pack = packStacks?.get(token);
    // A page without the pack's tokens, such as a test's bare document, is left as it is.
    if (!pack) continue;
    const families = fontStack(scripts, manifest, role);
    if (families.length) root.style.setProperty(token, withFallbacks(pack, families));
    else root.style.removeProperty(token);
  }
  // Only the sets of scripts in use are declared, each from where its manifest lies.
  const rules = registered.map(({ manifest: own, base }) => fontFaceRules(own, base, scripts)).filter(Boolean).join("\n");
  let style = document.getElementById(STYLE_ID);
  if (!rules) { style?.remove(); return; }
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    document.head.append(style);
  }
  if (style.textContent !== rules) style.textContent = rules;
}

// Many names arrive in one frame; the stacks are worked out once for all of them.
function schedule() {
  if (scheduled) return;
  scheduled = true;
  if (typeof queueMicrotask === "function") queueMicrotask(apply); else void Promise.resolve().then(apply);
}

function reconnect() {
  if (manifestState === "loading") {
    onlineDuringLoad = true;
  } else if (manifestState === "unavailable" && language) {
    pending = undefined;
    void showFonts(language);
  }
}

// A brand may change the stacks under the families put into them (brand.ts): they are read again, from what the
// root element has now.
if (typeof window !== "undefined") {
  window.addEventListener(TOKENS_CHANGED, () => { packStacks = undefined; schedule(); });
  window.addEventListener("online", reconnect);
}

/**
 * Adds a deployment's sets. `base` is where their files lie, on the page's own origin: the directory of the
 * manifest. The application that bundles font packages calls this with the addresses its build gave the files.
 * A manifest that is not valid is refused with the reason (platform/intl/src/fonts.ts).
 */
export function registerFonts(manifest: unknown, base: string) {
  registered.push({ manifest: parseFontManifest(manifest), base });
  schedule();
}

/** Where the deployment says its manifest lies, when it does: the `content` of the `workspace-fonts` meta tag. */
function declaredManifest(): URL | undefined {
  const declared = document.querySelector<HTMLMetaElement>(`meta[name="${FONTS_META}"]`)?.content.trim();
  if (!declared) return undefined;
  try {
    const address = new URL(declared, document.baseURI);
    // A manifest on another origin is not read: the deployment's fonts are the deployment's own.
    return address.origin === window.location.origin ? address : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sets the fonts for the interface language, and reads the deployment's manifest the first time. Called when the
 * language is shown; the page does not wait for it, since text shows in a system font until a file is here.
 */
export function showFonts(locale: LocaleTag): Promise<void> {
  language = locale;
  schedule();
  pending ??= (async () => {
    const address = typeof document === "undefined" ? undefined : declaredManifest();
    if (!address) { manifestState = undefined; return; }
    manifestState = "loading";
    try {
      const answer = await fetch(address, { credentials: "same-origin", mode: "same-origin" });
      if (!answer.ok) { manifestState = "unavailable"; return; }
      registerFonts(await answer.json(), new URL(".", answer.url || address).pathname);
      manifestState = "ready";
    } catch (error) {
      manifestState = "unavailable";
      // A page is never held back, or broken, by its fonts: it keeps the system's and says why in the console.
      console.warn("The deployment's font manifest was not used.", error);
    } finally {
      // Going online can precede the old connection's rejection. Coalesce those events into one retry after failure.
      const retry = onlineDuringLoad && manifestState === "unavailable";
      onlineDuringLoad = false;
      if (retry) reconnect();
    }
  })();
  return pending;
}

/**
 * Tells the page that a text is on screen, so that the scripts it is written in have their fonts. Called where a
 * person's own text is drawn, such as a file's name; a text in Latin letters costs one test of a pattern.
 */
export function needFontsFor(text: string) {
  let added = false;
  for (const script of scriptsIn(text)) {
    if (!seen.has(script)) { seen.add(script); added = true; }
  }
  if (added) schedule();
}

/** What is in force, for the tests and for an operations view: the scripts in order and the sets with their versions. */
export function fontState() {
  return { ...(manifestState && { manifest: manifestState }), scripts: scriptOrder(languages(), [...seen]), sets: merged().sets.map(({ family, scripts, version, license }) => ({ family, scripts, version, license })) };
}
if (typeof globalThis !== "undefined") Object.defineProperty(globalThis, "openWorkspaceFonts", { value: { state: fontState }, configurable: true });
