import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { meetingMaterials } from "./meeting-materials.ts";

test("a private meeting brief cites each readable source and excludes inaccessible minutes and files", async () => {
  const ada: ExecutionContext = { workspace: "acme", actor: { kind: "person", id: "ada", name: "Ada" }, channel: "mcp", requestId: "prepare", scopes: ["read", "write"] };
  const registry = createRegistry();
  const results: Record<string, (input: Record<string, unknown>) => unknown> = {
    "todos.item.list": () => ({ items: [{ id: "t", state: "open", title: "Acme estimate" }, { id: "x", state: "done", title: "Acme closed" }] }),
    "minutes.summary.get": input => {
      if (input.summary === "restricted") throw new WorkspaceError("forbidden", "Private minutes");
      return { state: "ready", you: { export: input.summary !== "read-only" }, structuredResult: [{ kind: "decision", text: input.summary === "read-only" ? "No export" : "Approved phase one" }] };
    },
    "drive.file.read": () => "ignored",
    "chat.message.search": () => ({ results: [{ id: "m", conversation: "c", thread: "root", sender: { id: "bob" }, text: "Review the [price](https://outside.example)." }] }),
    "mail.mailbox.list": () => ({ mailboxes: [{ kind: "personal", address: "ada@example.test", rights: { read: true } }, { kind: "personal", address: "bob@example.test", rights: { read: false } }] }),
    "mail.message.search": input => { assert.equal(input.mailbox, "ada@example.test"); return { messages: [{ id: "em", from: "Acme", subject: "Estimates", preview: "Updated quote" }] }; },
  };
  registry.register(Object.entries(results).map(([id, answer]) => {
    const definition: CapabilityDefinition = { id, module: id.split(".")[0], version: 1, description: "Read a test source.", kind: "query", effect: "none", execution: "inline",
      input: { type: "object" }, output: {}, channels: ["mcp"], requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "test.fixture" }], openWorld: false, idempotent: true };
    return { definition, run: async (input: Record<string, unknown>, caller: ExecutionContext) => { assert.equal(caller.actor.id, "ada"); return answer(input); } };
  }));
  const event = { id: "e", title: "Acme", createdBy: "bob", attendees: [{ id: "ada" }], attachments: [
    { type: "minutes.summary", id: "ok" }, { type: "minutes.summary", id: "restricted" }, { type: "minutes.summary", id: "read-only" },
    { type: "drive.file", id: "plan" }, { type: "drive.file", id: "private" },
  ] };
  const brief = await meetingMaterials({ registry, origin: "https://workspace.example", documents: {
    metadata: async (_caller, id) => id === "plan" ? { id, kind: "doc", name: "Specification", mine: false } : undefined,
  } }, ada, event, "2026-12-03T10:00:00.000Z");
  for (const link of ["/meet/minutes/ok/0", "/calendar/tasks/item/t", "/file/plan", "/chat/c/c/t/root/m/m", "/mail/ada%40example.test/all/em"])
    assert.ok(brief.text.includes("https://workspace.example/#" + link), link);
  for (const text of ["Approved phase one", "Acme estimate", "Updated quote", "Specification"]) assert.ok(brief.text.includes(text));
  assert.doesNotMatch(brief.text, /No export|Private minutes|restricted|file\/private|Acme closed|\]\(https:\/\/outside/);
});
