import assert from "node:assert/strict";
import { test } from "node:test";
import { onAgentPage, takeAgentToken, takeHeldToken, watchAgentToken } from "./agent-page.ts";

test("a browser agent's page takes its token out of the address and keeps it for its document alone (AGP-053)", () => {
  const replaced: string[] = [];
  const history = { replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { replaced.push(String(url)); } };
  takeAgentToken({ hash: "#/file/quote%201/agent?token=secret-1", pathname: "/", search: "" }, history);
  assert.deepEqual(replaced, ["/#/file/quote%201/agent"]);
  assert.equal(takeHeldToken("another"), undefined);
  assert.equal(onAgentPage("quote 1", "#/file/quote%201/agent"), true);
  assert.equal(onAgentPage("quote 1", "#/file/quote%201"), false);
  assert.equal(onAgentPage("quote 1", "#/file/quote%201/worktree/w"), false);

  // Any other address is left as it is.
  takeAgentToken({ hash: "#/file/quote%201", pathname: "/", search: "" }, history);
  takeAgentToken({ hash: "#/file/quote%201/agent", pathname: "/", search: "" }, history);
  assert.equal(replaced.length, 1);
  // The editor takes it once; nothing else finds it afterwards.
  assert.equal(takeHeldToken("quote 1"), "secret-1");
  assert.equal(takeHeldToken("quote 1"), undefined);
});

test("a page that moves to an agent's page without loading takes the token out before the shell reads the address", () => {
  const listeners: (() => void)[] = [];
  const location = { hash: "#/", pathname: "/", search: "" };
  const page = {
    location, addEventListener: (type: string, listener: () => void) => { assert.equal(type, "hashchange"); listeners.push(listener); },
    history: { replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { location.hash = String(url).slice(1); } },
  };
  watchAgentToken(page as never);
  // The shell's listener comes after, and reads the address as the first one left it.
  let seen = "";
  listeners.push(() => { seen = location.hash; });
  location.hash = "#/file/plan/agent?token=secret-2";
  for (const listener of listeners) listener();
  assert.equal(seen, "#/file/plan/agent");
  assert.equal(takeHeldToken("plan"), "secret-2");
});
