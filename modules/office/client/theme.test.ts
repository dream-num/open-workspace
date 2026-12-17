import assert from "node:assert/strict";
import { test } from "node:test";
import { TOKENS_CHANGED } from "@open-workspace/client-core/brand";
import { editorTheme, syncEditorTheme } from "./theme.ts";

function fakeRoot(initial: Record<string, string>, theme?: string) {
  const vars = new Map(Object.entries(initial));
  const dataset: Record<string, string | undefined> = theme ? { theme } : {};
  const classes = new Map<string, boolean>();
  const root = { dataset, classList: { toggle: (name: string, value: boolean) => classes.set(name, value) } } as unknown as HTMLElement;
  const previousGetComputedStyle = globalThis.getComputedStyle;
  (globalThis as unknown as { getComputedStyle: typeof getComputedStyle }).getComputedStyle = (() => ({
    getPropertyValue: (name: string) => vars.get(name) ?? "",
  })) as unknown as typeof getComputedStyle;
  return {
    root, classes,
    setVar: (name: string, value: string) => { vars.set(name, value); },
    setTheme: (next: string | undefined) => {
      if (next === undefined) delete dataset.theme;
      else dataset.theme = next;
    },
    restore: () => {
      (globalThis as unknown as { getComputedStyle: typeof getComputedStyle }).getComputedStyle = previousGetComputedStyle;
    },
  };
}

test("editorTheme maps installed --ow-palette tokens and data-theme to Univer", () => {
  const env = fakeRoot({ "--ow-palette-primary-600": "#0b57d0", "--ow-palette-neutral-50": "#f8fafd" }, "dark");
  try {
    const result = editorTheme(env.root);
    assert.equal(result.darkMode, true);
    assert.equal(result.theme.primary[600], "#0b57d0");
    assert.equal(result.theme.gray[50], "#f8fafd");
  } finally {
    env.restore();
  }
});

test("syncEditorTheme updates Univer live on token and dark-mode changes and unsubscribes cleanly", () => {
  const env = fakeRoot({ "--ow-palette-primary-600": "#0b57d0" });
  const events = new EventTarget();
  const themes: string[] = [];
  const darkModes: boolean[] = [];
  let observerCallback: (() => void) | undefined;
  let disconnected = false;
  const previousObserver = globalThis.MutationObserver;
  class FakeMutationObserver {
    constructor(callback: () => void) { observerCallback = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;
  try {
    const stop = syncEditorTheme(
      {
        setTheme: (theme) => { themes.push(theme.primary[600]); },
        toggleDarkMode: (dark) => { darkModes.push(dark); },
      },
      { root: env.root, events },
    );

    // No-op notification should not push duplicate updates.
    events.dispatchEvent(new Event(TOKENS_CHANGED));
    assert.deepEqual(themes, []);
    assert.deepEqual(darkModes, []);

    // Brand or pack primary token update syncs Univer's theme palette.
    env.setVar("--ow-palette-primary-600", "#0f6cbd");
    events.dispatchEvent(new Event(TOKENS_CHANGED));
    assert.deepEqual(themes, ["#0f6cbd"]);
    assert.deepEqual(darkModes, []);

    // Toggling data-theme syncs Univer's dark mode.
    env.setTheme("dark");
    observerCallback?.();
    assert.deepEqual(themes, ["#0f6cbd"]);
    assert.deepEqual(darkModes, [true]);

    // Switching back to light syncs again.
    env.setTheme(undefined);
    observerCallback?.();
    assert.deepEqual(darkModes, [true, false]);

    // Stopping disconnects the observer and removes the listener.
    stop();
    assert.equal(disconnected, true);
    env.setVar("--ow-palette-primary-600", "#111111");
    events.dispatchEvent(new Event(TOKENS_CHANGED));
    assert.deepEqual(themes, ["#0f6cbd"]);
  } finally {
    (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver = previousObserver;
    env.restore();
  }
});

test("syncEditorTheme reconciles stale initial theme and darkMode immediately on attach", () => {
  const env = fakeRoot({ "--ow-palette-primary-600": "#0f6cbd" }, "dark");
  const events = new EventTarget();
  const themes: string[] = [];
  const darkModes: boolean[] = [];
  const staleTheme = editorTheme(env.root).theme;
  staleTheme.primary[600] = "#0b57d0";
  try {
    const stop = syncEditorTheme(
      {
        getCurrentTheme: () => staleTheme,
        isDarkMode: () => false,
        setTheme: (theme) => { themes.push(theme.primary[600]); },
        toggleDarkMode: (dark) => { darkModes.push(dark); },
      },
      { root: env.root, events },
    );
    assert.deepEqual(themes, ["#0f6cbd"]);
    assert.deepEqual(darkModes, [true]);
    stop();
  } finally {
    env.restore();
  }
});

test("a private presentation override follows brand changes and restores the workspace mode on close", () => {
  const env = fakeRoot({ "--ow-palette-primary-600": "#0b57d0" }, "dark");
  const applied: boolean[] = [];
  const colors: string[] = [];
  let override: boolean | undefined;
  let changed: (() => void) | undefined;
  try {
    const stop = syncEditorTheme({
      setTheme: theme => colors.push(theme.primary[600]),
      toggleDarkMode: dark => applied.push(dark),
    }, {
      root: env.root,
      events: { addEventListener() {}, removeEventListener() {} },
      darkMode: {
        getSnapshot: () => override,
        subscribe(listener) {
          changed = listener;
          return () => { changed = undefined; };
        },
      },
    });
    override = false;
    changed?.();
    env.setVar("--ow-palette-primary-600", "#0f6cbd");
    changed?.();
    assert.deepEqual(colors, ["#0f6cbd"]);
    assert.deepEqual(applied, [false]);
    assert.equal(env.root.dataset.theme, "dark");
    stop();
    assert.equal(env.classes.get("univer-dark"), true);
    assert.equal(changed, undefined);
  } finally {
    env.restore();
  }
});
