import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResolvedCard } from "@open-workspace/core/resource-links";
import { createResourceLinks } from "./resource-links.ts";

const makeContext = (workspace: string, userId: string): ExecutionContext => ({
  workspace,
  role: "member",
  actor: { kind: "person", id: userId, name: userId },
  scopes: ["read"],
  channel: "page",
  requestId: "req-1",
});

test("createResourceLinks parses module patterns, batches resolution, and isolates restricted/cross-org readers", async () => {
  const links = createResourceLinks("https://app.example.com");
  let batchCalls = 0;

  links.register({
    declaration: {
      module: "sample",
      patterns: ["#/sample/:id", "#/sample/:id?heading=:heading"],
      types: ["sample.item"],
    },
    async resolve(context, items) {
      batchCalls++;
      return items.map((item): ResolvedCard => {
        if (context.actor.id === "ada" && item.ref.id === "s1") {
          return {
            ref: item.ref,
            state: "ok",
            kind: "doc",
            name: "Design Spec",
            owner: { id: "ada", name: "Ada", isCaller: true },
            activity: { savedAt: 1000, openedAt: 1000 },
            reader: { role: "manager", canShare: true, canManage: true },
            summarize: true,
          };
        }
        // Even if a buggy module accidentally attaches a name to a restricted card, the registry strips it.
        return {
          ref: item.ref,
          state: "restricted",
          name: "MUST NOT LEAK",
        } as unknown as ResolvedCard;
      });
    },
  });

  const parsed = links.parse("https://app.example.com/#/sample/s1?heading=intro", "org-1");
  assert.deepEqual(parsed, {
    url: "https://app.example.com/#/sample/s1?heading=intro",
    module: "sample",
    ref: { workspace: "org-1", type: "sample.item", id: "s1" },
    target: { heading: "intro" },
  });

  const adaCards = await links.resolve(makeContext("org-1", "ada"), [
    parsed!,
    { workspace: "org-1", type: "sample.item", id: "s2" },
    { workspace: "other-org", type: "sample.item", id: "s1" },
  ]);
  assert.equal(batchCalls, 1, "same-org refs of one module resolve in one batch");
  assert.equal(adaCards[0]!.state, "ok");
  if (adaCards[0]!.state === "ok") assert.equal(adaCards[0]!.name, "Design Spec");
  assert.deepEqual(adaCards[1], {
    ref: { workspace: "org-1", type: "sample.item", id: "s2" },
    state: "restricted",
  });
  assert.deepEqual(adaCards[2], {
    ref: { workspace: "other-org", type: "sample.item", id: "s1" },
    state: "restricted",
  });

  const danCards = await links.resolve(makeContext("org-1", "dan"), [parsed!]);
  assert.deepEqual(danCards, [{
    ref: { workspace: "org-1", type: "sample.item", id: "s1" },
    target: { heading: "intro" },
    url: "https://app.example.com/#/sample/s1?heading=intro",
    state: "restricted",
  }]);
});
