import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearSurfaceRegistration,
  getAppShellElement,
  getShellContribution,
  getShellMeta,
  setAppShellElement,
  subscribeShellMeta,
  subscribeShellSlot,
  updateSurfaceRegistration,
} from "./shell-store.ts";

test("split shell store isolates meta notifications from dynamic barSearch updates", () => {
  const token = Symbol("drive");
  let metaCalls = 0;
  let searchCalls = 0;
  let helpCalls = 0;

  const unsubMeta = subscribeShellMeta(() => { metaCalls += 1; });
  const unsubSearch = subscribeShellSlot("barSearch", () => { searchCalls += 1; });
  const unsubHelp = subscribeShellSlot("helpExtras", () => { helpCalls += 1; });

  updateSurfaceRegistration(token, { mode: "workspace", hasSidebar: true, appId: "drive" }, { barSearch: "q1" });
  assert.equal(metaCalls, 1);
  assert.equal(searchCalls, 1);
  assert.equal(helpCalls, 0);
  assert.deepEqual(getShellMeta(), { mode: "workspace", hasSidebar: true, appId: "drive" });
  assert.equal(getShellContribution("barSearch"), "q1");

  // Updating barSearch (e.g. typing in search input) does NOT fire meta or unrelated slot listeners.
  updateSurfaceRegistration(token, { mode: "workspace", hasSidebar: true, appId: "drive" }, { barSearch: "q2" });
  assert.equal(metaCalls, 1);
  assert.equal(searchCalls, 2);
  assert.equal(helpCalls, 0);
  assert.equal(getShellContribution("barSearch"), "q2");

  // A new route mounting before the old route cleans up keeps the new route's registration intact.
  const nextToken = Symbol("chat");
  updateSurfaceRegistration(nextToken, { mode: "workspace", hasSidebar: true, appId: "chat" }, { barSearch: "chat-q" });
  clearSurfaceRegistration(token);
  assert.equal(getShellMeta().appId, "chat");
  assert.equal(getShellContribution("barSearch"), "chat-q");

  clearSurfaceRegistration(nextToken);
  assert.deepEqual(getShellMeta(), { mode: "workspace", hasSidebar: false });
  assert.equal(getShellContribution("barSearch"), undefined);

  unsubMeta();
  unsubSearch();
  unsubHelp();
});

test("appShellElement records and clears the mounted .ow-app container reference", () => {
  assert.equal(getAppShellElement(), null);
  const fakeEl = { tagName: "DIV" } as unknown as HTMLElement;
  setAppShellElement(fakeEl);
  assert.equal(getAppShellElement(), fakeEl);
  setAppShellElement(null);
  assert.equal(getAppShellElement(), null);
});
