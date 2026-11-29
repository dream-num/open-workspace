import assert from "node:assert/strict";
import { test } from "node:test";

/*
 * The fonts of a page (G5; GLB-043): which families the interface pack's stacks fall back to for a reader's
 * language and for the scripts their content shows, and that a deployment's manifest is read from the page's own
 * origin and nowhere else. A browser is stood in for by the few things the module touches; the fonts are a
 * stand-in too: made-up families and files that are never fetched. That a real browser then draws with them is the
 * end-to-end test's (tests/text.spec.ts).
 */

const pack: Record<string, string> = {
  "--ow-font-family-display": "\"Google Sans Variable\", \"Roboto Variable\", system-ui, sans-serif",
  "--ow-font-family-body": "\"Roboto Variable\", system-ui, sans-serif",
  "--ow-font-family-mono": "ui-monospace, Menlo, monospace",
};
const standIn = {
  version: 1,
  sets: [
    { family: "Stand-in Sans SC", scripts: ["Hans"], version: "1.000", license: "OFL-1.1", faces: [{ src: "sc/regular.woff2", format: "woff2", unicodeRange: "U+4E00-9FFF" }] },
    { family: "Stand-in Sans JP", scripts: ["Jpan"], version: "2.001", license: "OFL-1.1", faces: [{ src: "jp/regular.woff2", format: "woff2" }] },
    { family: "Stand-in Kufi", scripts: ["Arab"], version: "1.000", license: "OFL-1.1", faces: [{ src: "arabic/kufi.woff2", format: "woff2" }] },
    { family: "Stand-in Mono SC", scripts: ["Hans"], role: "mono", version: "1.000", license: "OFL-1.1", faces: [{ src: "sc/mono.woff2", format: "woff2" }] },
  ],
};

const warn = console.warn;
test.after(() => { console.warn = warn; });

interface Page { inline: Map<string, string>; styles: Map<string, { textContent: string }>; requests: string[]; warnings: unknown[][]; dataset: Record<string, string>; reconnect(): void }

/** A page as the module sees one: the root's inline style, the head's style elements, the meta tag and what was fetched. */
function page(options: { meta?: string; manifest?: unknown; status?: number; languages?: string[] } = {}): Page {
  const online: (() => void)[] = [];
  const state: Page = { inline: new Map(), styles: new Map(), requests: [], warnings: [], dataset: {},
    reconnect: () => online.forEach(listener => listener()) };
  const root = {
    dataset: state.dataset,
    style: { setProperty: (name: string, value: string) => void state.inline.set(name, value), removeProperty: (name: string) => void state.inline.delete(name) },
  };
  const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set("document", {
    documentElement: root, readyState: "complete", baseURI: "https://workspace.example/app/",
    head: { append: (element: { id: string; textContent: string }) => void state.styles.set(element.id, element) },
    getElementById: (id: string) => state.styles.get(id),
    createElement: () => ({ id: "", textContent: "", remove(this: { id: string }) { state.styles.delete(this.id); } }),
    querySelector: (selector: string) => (selector === "meta[name=\"workspace-fonts\"]" && options.meta !== undefined ? { content: options.meta } : null),
  });
  set("window", { location: { origin: "https://workspace.example" }, addEventListener(event: string, listener: () => void) { if (event === "online") online.push(listener); } });
  // What the stylesheets give when nothing is set on the element itself, as the cascade would.
  set("getComputedStyle", () => ({ getPropertyValue: (name: string) => state.inline.get(name) ?? pack[name] ?? "" }));
  set("navigator", { languages: options.languages ?? ["en-US"] });
  set("fetch", async (address: URL | string) => {
    state.requests.push(String(address));
    return { ok: (options.status ?? 200) === 200, json: async () => options.manifest };
  });
  console.warn = (...parts: unknown[]) => void state.warnings.push(parts);
  return state;
}
/** The module, fresh: it keeps what one page registered, so each page of these tests loads its own. */
const load = (name: string) => import(`./fonts.ts?${name}`) as Promise<typeof import("./fonts.ts")>;
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("GLB-043: a reader's language and the scripts of their content choose the fallback fonts, the deployment's before the system's", async () => {
  const state = page();
  const fonts = await load("stacks");
  await fonts.showFonts("en-US");
  await settle();
  // An English page showing Latin text keeps the pack's stacks as they are and asks for nothing.
  assert.deepEqual([...state.inline], []);
  assert.equal(state.styles.size, 0);
  assert.deepEqual(state.requests, []);
  assert.deepEqual(fonts.fontState(), { scripts: [], sets: [] });

  // A Chinese name comes on screen: the system's Chinese fonts stand behind the pack's, before the generic ones.
  fonts.needFontsFor("Quarterly report.xlsx");
  fonts.needFontsFor("季度报告");
  await settle();
  assert.equal(state.inline.get("--ow-font-family-display"),
    "\"Google Sans Variable\", \"Roboto Variable\", \"PingFang SC\", \"Microsoft YaHei\", \"Noto Sans CJK SC\", \"Noto Sans SC\", \"Source Han Sans SC\", \"PingFang TC\", \"Microsoft JhengHei\", \"Noto Sans CJK TC\", \"Noto Sans TC\", \"Source Han Sans TC\", \"Hiragino Sans\", \"Hiragino Kaku Gothic ProN\", \"Yu Gothic UI\", \"Meiryo\", \"Noto Sans CJK JP\", \"Noto Sans JP\", \"Apple SD Gothic Neo\", \"Malgun Gothic\", \"Noto Sans CJK KR\", \"Noto Sans KR\", system-ui, sans-serif");
  assert.equal(state.dataset.fontScripts, "Hans Hant Jpan Kore");
  assert.equal(state.styles.size, 0);

  // The deployment's sets are registered: they come first for their script, and only scripts in use are declared.
  fonts.registerFonts(standIn, "/assets/fonts/");
  await settle();
  const display = state.inline.get("--ow-font-family-display")!;
  assert.ok(display.startsWith("\"Google Sans Variable\", \"Roboto Variable\", \"Stand-in Sans SC\", \"PingFang SC\""), display);
  assert.ok(display.indexOf("Stand-in Sans SC") < display.indexOf("Stand-in Sans JP") && display.endsWith(", system-ui, sans-serif"));
  assert.ok(state.inline.get("--ow-font-family-body")!.startsWith("\"Roboto Variable\", \"Stand-in Sans SC\""));
  assert.ok(state.inline.get("--ow-font-family-mono")!.startsWith("\"Stand-in Mono SC\", \"Stand-in Sans SC\", \"PingFang SC\""));
  assert.ok(state.inline.get("--ow-font-family-mono")!.endsWith(", ui-monospace, Menlo, monospace"));
  const rules = state.styles.get("ow-fonts")!.textContent;
  assert.ok(rules.includes("font-family: \"Stand-in Sans SC\";\n src: url(\"/assets/fonts/sc/regular.woff2\") format(\"woff2\");"));
  assert.ok(rules.includes("unicode-range: U+4E00-9FFF;") && rules.includes("font-display: swap;"));
  assert.ok(rules.includes("Stand-in Sans JP") && !rules.includes("Stand-in Kufi"));

  // Arabic appears in a name: its set is declared now, and stands after the Han ones the reader met first.
  fonts.needFontsFor("تقرير 2026");
  await settle();
  assert.ok(state.styles.get("ow-fonts")!.textContent.includes("src: url(\"/assets/fonts/arabic/kufi.woff2\")"));
  assert.ok(state.inline.get("--ow-font-family-display")!.includes("\"Stand-in Kufi\", \"Geeza Pro\""));
  assert.equal(state.dataset.fontScripts, "Arab Hans Hant Jpan Kore");

  // The interface language becomes Japanese: Han characters take the Japanese set first, and nothing is named twice.
  await fonts.showFonts("ja-JP");
  await settle();
  const japanese = state.inline.get("--ow-font-family-display")!;
  assert.ok(japanese.startsWith("\"Google Sans Variable\", \"Roboto Variable\", \"Stand-in Sans JP\", \"Hiragino Sans\""), japanese);
  assert.ok(japanese.indexOf("Stand-in Sans JP") < japanese.indexOf("Stand-in Sans SC"));
  assert.equal(japanese.match(/Stand-in Sans JP/g)?.length, 1);
  assert.equal(japanese.match(/Google Sans Variable/g)?.length, 1);
  assert.equal(state.dataset.fontScripts, "Jpan Arab Hans Hant Kore");
  assert.deepEqual(fonts.fontState().sets.map(({ family, version, license }) => `${family} ${version} ${license}`),
    ["Stand-in Sans SC 1.000 OFL-1.1", "Stand-in Sans JP 2.001 OFL-1.1", "Stand-in Kufi 1.000 OFL-1.1", "Stand-in Mono SC 1.000 OFL-1.1"]);
  // Nothing was ever fetched by the module itself: the browser fetches a file when a character needs it.
  assert.deepEqual(state.requests, []);
});

test("GLB-043: the reader's own languages decide whose Han shapes come first when the interface is in another", async () => {
  const state = page({ languages: ["en-US", "ko-KR"] });
  const fonts = await load("reader");
  await fonts.showFonts("en-US");
  await settle();
  // Korean is among the reader's languages, so its script is ready before any Korean text is shown.
  assert.equal(state.dataset.fontScripts, "Kore Hans Hant Jpan");
  assert.ok(state.inline.get("--ow-font-family-display")!.startsWith("\"Google Sans Variable\", \"Roboto Variable\", \"Apple SD Gothic Neo\""));
});

test("GLB-043: a deployment's manifest is read once from beside its page, and its files lie beside it", async () => {
  const state = page({ meta: "fonts/manifest.json", manifest: standIn });
  const fonts = await load("manifest");
  await fonts.showFonts("zh-CN");
  await fonts.showFonts("zh-CN");
  await settle();
  assert.deepEqual(state.requests, ["https://workspace.example/app/fonts/manifest.json"]);
  const rules = state.styles.get("ow-fonts")!.textContent;
  assert.ok(rules.includes("src: url(\"/app/fonts/sc/regular.woff2\") format(\"woff2\");"));
  assert.ok(!/url\("(?!\/app\/fonts\/)/.test(rules));
  assert.ok(state.inline.get("--ow-font-family-display")!.startsWith("\"Google Sans Variable\", \"Roboto Variable\", \"Stand-in Sans SC\", \"PingFang SC\""));
  assert.deepEqual(state.warnings, []);
});

test("GLB-043: nothing is fetched without the tag, from another origin, or kept from a manifest that names one", async () => {
  // No tag: nothing is asked for, and no page of a deployment without fonts sees a failed request.
  const plain = page();
  await (await load("none")).showFonts("zh-CN");
  await settle();
  assert.deepEqual(plain.requests, []);
  assert.ok(plain.inline.get("--ow-font-family-display")!.includes("\"PingFang SC\""));

  // A manifest on another origin is not read.
  for (const [index, meta] of ["https://fonts.googleapis.com/css2?family=Noto+Sans+SC", "//cdn.example/fonts/manifest.json", "http://[bad"].entries()) {
    const elsewhere = page({ meta, manifest: standIn });
    await (await load(`elsewhere-${index}`)).showFonts("zh-CN");
    await settle();
    assert.deepEqual(elsewhere.requests, [], meta);
    assert.equal(elsewhere.styles.size, 0, meta);
  }

  // A manifest whose files are on a public font service is refused whole; the page keeps the system's fonts and says why.
  const foreign = page({ meta: "/fonts/manifest.json", manifest: { version: 1, sets: [{ ...standIn.sets[0], faces: [{ src: "https://fonts.gstatic.com/s/noto.woff2", format: "woff2" }] }] } });
  const fonts = await load("foreign");
  await fonts.showFonts("zh-CN");
  await settle();
  assert.deepEqual(foreign.requests, ["https://workspace.example/fonts/manifest.json"]);
  assert.equal(foreign.styles.size, 0);
  assert.deepEqual(fonts.fontState().sets, []);
  assert.equal(foreign.warnings.length, 1);
  assert.ok(foreign.inline.get("--ow-font-family-display")!.includes("\"PingFang SC\""));

  // A manifest that is not there leaves the page as it was, without a word.
  const missing = page({ meta: "fonts/manifest.json", status: 404 });
  await (await load("missing")).showFonts("zh-CN");
  await settle();
  assert.equal(missing.styles.size, 0);
  assert.deepEqual(missing.warnings, []);
});

test("a restored deployment font manifest is read once after reconnecting and reports the recovered state", async () => {
  const endpoint = { meta: "/fonts/manifest.json", status: 503, manifest: standIn };
  const state = page(endpoint), fonts = await load("reconnect");
  await fonts.showFonts("zh-CN");
  await fonts.showFonts("ar-SA");
  assert.equal(state.requests.length, 1);
  const failure = fonts.fontState();

  endpoint.status = 200;
  state.reconnect();
  state.reconnect();
  await fonts.showFonts("ar-SA");
  assert.equal(state.requests.length, 2);
  assert.equal(failure.manifest, "unavailable");
  assert.equal(fonts.fontState().manifest, "ready");
  assert.equal(fonts.fontState().sets.length, standIn.sets.length);
  state.reconnect();
  await settle();
  assert.equal(state.requests.length, 2);
});

test("an online event during a font request retries only a late failure", async () => {
  for (const firstStatus of [503, 200]) {
    const endpoint = { meta: "/fonts/manifest.json", status: firstStatus, manifest: standIn };
    const state = page(endpoint), fonts = await load("late-" + firstStatus);
    const send = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = async (...args) => {
      const response = await send(...args);
      if (state.requests.length === 1) await gate;
      return response;
    };
    const initial = fonts.showFonts("zh-CN");
    state.reconnect();
    state.reconnect();
    assert.equal(state.requests.length, 1);
    endpoint.status = 200;
    release();
    await initial;
    await settle();
    assert.equal(state.requests.length, firstStatus === 503 ? 2 : 1);
    assert.equal(fonts.fontState().manifest, "ready");
  }
});
