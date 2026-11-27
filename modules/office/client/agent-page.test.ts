import assert from "node:assert/strict";
import { test } from "node:test";
import { agentToken, onAgentPage, takeAgentToken } from "./agent-page.ts";

test("a browser agent's page takes its token out of the address and keeps it for its document alone (AGP-053)", () => {
  const replaced: string[] = [];
  const history = { replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { replaced.push(String(url)); } };
  takeAgentToken({ hash: "#/file/quote%201/agent?token=secret-1", pathname: "/", search: "" }, history);
  assert.deepEqual(replaced, ["/#/file/quote%201/agent"]);
  assert.equal(agentToken("quote 1"), "secret-1");
  assert.equal(agentToken("another"), undefined);
  assert.equal(onAgentPage("quote 1", "#/file/quote%201/agent"), true);
  assert.equal(onAgentPage("quote 1", "#/file/quote%201"), false);
  assert.equal(onAgentPage("quote 1", "#/file/quote%201/worktree/w"), false);

  // Any other address is left as it is.
  takeAgentToken({ hash: "#/file/quote%201", pathname: "/", search: "" }, history);
  takeAgentToken({ hash: "#/file/quote%201/agent", pathname: "/", search: "" }, history);
  assert.equal(replaced.length, 1);
  assert.equal(agentToken("quote 1"), "secret-1");
});
