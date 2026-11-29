import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilityOf, type FileCapabilities } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mailHistory } from "./mail-history.ts";

const context: ExecutionContext = { workspace: "office", actor: { kind: "person", id: "reader", name: "Reader" },
  channel: "page", scopes: ["read"], requestId: "question" };
const input = { mailbox: "orders@example.test", question: "When is the Cedar delivery?" };
const message = { id: "provider-only-identifier", text: "Delivery is on 3 June.", subject: "Cedar" };
const viewer = Object.fromEntries(Object.keys(capabilityOf).map(key => [key, key === "canRead"])) as unknown as FileCapabilities;

function fixture(beforeSend: (leg: number, state: { readable: boolean; included: boolean }) => void, excerpt = "on 3 June") {
  const state = { readable: true, included: true };
  const sent: number[] = [];
  let calls = 0;
  const service = mailHistory({
    use: "copilot.chat",
    authorization: { async check(caller, ref, action) {
      assert.deepEqual([caller, ref, action], [context, { workspace: context.workspace, type: "mail.mailbox", id: input.mailbox }, "read"]);
      if (!state.readable) throw new WorkspaceError("forbidden", "Access removed.");
      return { role: "viewer", owner: false, capabilities: viewer };
    } },
    registry: {
      async check() { return { findings: [] }; },
      async execute(id, args, caller) {
        assert.deepEqual(caller, context);
        if (id === "mail.message.search") {
          assert.deepEqual(args, { mailbox: input.mailbox, folder: "all", text: "Cedar", limit: 5 });
          return { mailbox: input.mailbox, messages: state.included ? [{ id: message.id }] : [] };
        }
        assert.equal(id, "mail.thread.get");
        assert.deepEqual(args, { mailbox: input.mailbox, message: message.id });
        return { mailbox: input.mailbox, messages: [message] };
      },
    },
    models: {
      async available() { return { state: "ready" }; },
      async generate(request) {
        const leg = ++calls;
        // The model queue calls authorize again when a provider slot opens, immediately before sending a request.
        beforeSend(leg, state);
        await request.authorize!();
        sent.push(leg);
        return { finish: "stop", toolCalls: [], usage: {}, text: "",
          output: leg === 1 ? { term: "Cedar" } : { source: 1, excerpt } };
      },
    },
  });
  return { ask: () => service.run(input, context), sent };
}

test("a shared mailbox revoked in the model queue cannot be sent to either provider leg", async () => {
  for (const blocked of [1, 2]) {
    const { ask, sent } = fixture((leg, state) => { if (leg === blocked) state.readable = false; });
    await assert.rejects(async () => ask(), { code: "forbidden" });
    assert.deepEqual(sent, blocked === 1 ? [] : [1]);
  }
});

test("mail that leaves All Mail in the provider queue is excluded even if its thread is still readable", async () => {
  const { ask, sent } = fixture((leg, state) => { if (leg === 2) state.included = false; });
  await assert.rejects(async () => ask(), { code: "conflict" });
  assert.deepEqual(sent, [1]);
});

test("a purported excerpt that the cited email does not contain cannot become an answer", async () => {
  const { ask } = fixture(() => {}, "on 4 July");
  await assert.rejects(async () => ask(), { code: "unavailable" });
});
