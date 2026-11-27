import assert from "node:assert/strict";
import { test } from "node:test";
import type { IUniverCollabWorktreeService } from "@univerjs-pro/collaboration-worktree-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Documents } from "@open-workspace/server-core/documents";
import type { WorktreeRecord } from "./records.ts";
import { guardWorktrees } from "./sdk.ts";
import { authorOf } from "./service.ts";

/*
 * The SDK's Worktree endpoint, as guardWorktrees holds it to the workspace's rules: an agent's or an app's call is
 * decided by the pipeline at each call, by its grant's items as they stand then, and reaches only its own worktree.
 */

const ada: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r" };
const app = (client: string): ExecutionContext => ({ ...ada, delegation: { client, name: client, grant: `grant-${client}` } });
const writer = app("writer");
const other = app("other");

function setup() {
  type Handler = (ctx: unknown, next: () => Promise<void>) => Promise<void>;
  const handlers = new Map<string, Handler>();
  const service = { use: (name: string, handler: Handler) => { handlers.set(name, handler); } } as unknown as IUniverCollabWorktreeService;
  const worktrees: Record<string, WorktreeRecord> = {
    mine: { id: "mine", workspace: "default", file: "quote", author: authorOf(writer) } as WorktreeRecord,
    theirs: { id: "theirs", workspace: "default", file: "quote", author: authorOf(other) } as WorktreeRecord,
  };
  const revoked = new Set<string>();
  const admitted: string[] = [];
  const guard = guardWorktrees(service, {
    repository: { worktree: async (_workspace, id) => worktrees[id] },
    documents: { allowed: async () => true } as unknown as Documents,
    pipeline: {
      async admit(context, capability, input) {
        const act = capability === "office.worktree.get" ? "read" : "write_worktree";
        if (revoked.has(`${context.delegation?.client}:${act}`)) throw new WorkspaceError("forbidden", `This app was not given ${act} on this file.`, { detail: { resolution: "approve_yourself", act } });
        admitted.push(`${context.delegation?.client ?? context.actor.id}:${capability}:${JSON.stringify(input)}`);
      },
      admits: async () => true,
    },
  });
  const call = async (name: string, context: ExecutionContext, worktreeID: string) => {
    let ran = false;
    const request = { worktreeID, unitID: "quote", changeset: { unitID: "quote" } };
    await handlers.get(name)!({ customData: { context }, request }, async () => { ran = true; });
    return ran;
  };
  return { guard, call, revoked, admitted };
}

const refused = /PERMISSION_DENIED|not given|only the worktree it is the author of/;

test("an app's reads and writes of its worktree are decided by the pipeline at each call, and stop once its item is revoked", async () => {
  const { call, revoked, admitted, guard } = setup();
  assert.equal(await call("readUnitData", writer, "mine"), true);
  assert.equal(await call("submitChangeset", writer, "mine"), true);
  assert.equal(await call("readWorktreeData", writer, "mine"), true);
  assert.equal(await guard.joins({ context: writer }, "mine", "quote"), true);
  assert.deepEqual(admitted, [
    'writer:office.worktree.get:{"id":"quote","worktree":"mine"}', 'writer:office.worktree.open:{"id":"quote"}',
    'writer:office.worktree.get:{"id":"quote","worktree":"mine"}', 'writer:office.worktree.get:{"id":"quote","worktree":"mine"}',
  ]);
  revoked.add("writer:write_worktree");
  await assert.rejects(call("submitChangeset", writer, "mine"), /not given write_worktree/);
  assert.equal(await call("readUnitData", writer, "mine"), true, "it still reads");
  revoked.add("writer:read");
  await assert.rejects(call("readUnitData", writer, "mine"), /not given read/);
  assert.equal(await guard.joins({ context: writer }, "mine", "quote"), false);
});

test("an agent reads and writes only the worktree it is the author of; a person with access reads any", async () => {
  const { call, guard } = setup();
  for (const name of ["readUnitData", "submitChangeset", "readWorktreeData"]) await assert.rejects(call(name, other, "mine"), refused, name);
  assert.equal(await guard.joins({ context: other }, "mine", "quote"), false);
  assert.equal(await call("readUnitData", other, "theirs"), true);
  assert.equal(await call("readUnitData", ada, "mine"), true);
  assert.equal(await call("submitChangeset", ada, "theirs"), true, "a person with edit access joins an agent's worktree");
  assert.equal(await guard.joins({ context: ada }, "theirs", "quote"), true);
});
