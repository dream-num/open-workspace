import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, knowledgeStandIn, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Space group management by the space's agent through the full server stack (CA3; AGH-220 to AGH-227, HAT-79 to HAT-83),
 * over HTTP and MCP on both SQLite and PostgreSQL: real AX1 AGENT_DELEGATIONS (from identity), real AP3 workspace
 * requests, real AX2 AUDIENCES (from authorization), real organization groups, and real identity.activity.undo.
 */

interface Message { id: string; text: string; thread?: string; sender: { kind: string; id: string }; removed?: boolean }
interface PinView { conversation: string; message: string; text: string; pinnedBy: string; byAgent?: string }
interface FlagView { id: string; conversation: string; message: string; rule: string; state: string; resolvedBy?: string }
interface InactiveView { id: string; conversation: string; user: string; state: string }
interface RequestView {
  id: string; kind: string; state: string; capability?: string;
  resource?: { type: string; id: string };
  shown?: { advice?: { agent: string; summary: string; fit: string } };
}
interface ActivityStep { operation: string; capability: string; outcome: string; undo?: { available: boolean; capability?: string } }
interface ActivityTask { id: string; steps: ActivityStep[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: space management — welcomes, join requests with advice, duplicates/routing, private flags, pins with activity undo, and inactive proposals (HAT-79 to HAT-83, AGH-226)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const fixture = spaceAgentFixture({ answers: knowledgeStandIn(() => ({ refund: "", board: "" })) });
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,spaceagentfixture", WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture.module]).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { database } = server;
    const owner = await server.person("olive", "owner", "default", 3_600_000);

    const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
      for (let tries = 0; tries < 240; tries++) {
        const found = await read();
        if (found) return found;
        await wait(50);
      }
      assert.fail(`${what} did not happen`);
    };

    // Use a 1-second welcome batch window for fast end-to-end testing (default is 600s = 10 min).
    const own = (await server.capability("admin.setting.list", { scope: "organization" }, owner)).body.find((entry: { key: string }) => entry.key === "chat.agents.welcomeBatchSeconds");
    assert.equal((await server.capability("admin.setting.change", { key: "chat.agents.welcomeBatchSeconds", value: 1, expectedVersion: own?.own?.version ?? 0 }, owner)).status, 200);

    for (const channel of ["http", "mcp"] as const) await t.test(channel, async () => {
      const id = (name: string) => `${name}-${channel}`;
      const session = (name: string) => server.person(id(name), "member", "default", 3_600_000);
      const ada = await session("ada"), grace = await session("grace"), bob = await session("bob"),
        mei = await session("mei"), lee = await session("lee"), nina = await session("nina");
      const mochi = id("agent-ada");
      assert.ok(await database.accounts.putAgentAccount({ workspace: "default", id: mochi, person: id("ada"), name: `Mochi${channel}`, createdAt: Date.now(), updatedAt: Date.now() }));

      // Create an organization group "Engineering" containing Lee for HAT-80 directory advice & guarded auto-admit.
      const grpRes = await server.capability("organization.group.save", { name: `Engineering ${channel}`, description: "Core engineering team" }, owner);
      assert.equal(grpRes.status, 200, JSON.stringify(grpRes.body));
      const engGroupId = (grpRes.body as { id: string }).id;
      assert.equal((await server.capability("organization.group.add", { id: engGroupId, kind: "user", member: id("lee") }, owner)).status, 200);

      async function call(capability: string, input: object, who: Headers) {
        if (channel === "http") {
          const answer = await server.capability(capability, input, who);
          return { body: answer.body, error: answer.status >= 400 };
        }
        const { result, error } = (await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who)).body;
        assert.ok(result, `${capability}: ${error?.message}`);
        return { body: result.isError ? result.structuredContent : JSON.parse(result.content[0].text), error: Boolean(result.isError) };
      }
      const ok = async <T>(capability: string, input: object, who: Headers) => {
        const { body, error } = await call(capability, input, who);
        assert.equal(error, false, `${capability}: ${JSON.stringify(body)}`);
        return body as T;
      };
      const refused = async (capability: string, input: object, who: Headers) => {
        const { body, error } = await call(capability, input, who);
        assert.equal(error, true, `${capability} was allowed`);
        return body as { code: string; message?: string };
      };
      // In-person HTTP helper for capabilities explicitly marked personInPerson (left out of MCP or app calls).
      const httpOk = async <T>(capability: string, input: object, who: Headers) => {
        const answer = await server.capability(capability, input, who);
        assert.equal(answer.status, 200, `${capability}: ${JSON.stringify(answer.body)}`);
        return answer.body as T;
      };

      const billingSpace = (await ok<{ id: string }>("chat.conversation.create", {
        kind: "space", name: `Billing ${channel}`, description: "Invoices, refunds and payments", discoverable: true, people: [id("grace")],
      }, ada)).id;
      const space = (await ok<{ id: string }>("chat.conversation.create", {
        kind: "space", name: `Platform ${channel}`, discoverable: true, people: [id("grace")],
      }, ada)).id;
      await ok("chat.conversation.update", { conversation: space, settings: { joinApproval: true } }, ada);

      // Appoint space agent with welcoming + housekeeping + answering, written rules, welcome text, and related space.
      await ok("chat.agent.appoint", {
        conversation: space,
        duties: ["welcoming", "housekeeping", "answering"],
        rules: ["No vendor promotions or unsolicited sales pitches.", "Keep release updates in threads."],
        welcome: { intro: "Welcome to Platform!", startHere: "Check the pinned release calendar first." },
        relatedSpaces: [{ topic: "invoices billing payment", conversation: billingSpace }],
        admitGroups: [engGroupId],
      }, ada);
      await ok("chat.agent.mode.set", { conversation: space, mode: "managed" }, ada);

      const messages = async (who: Headers = ada, thread?: string) =>
        (await ok<{ messages: Message[] }>("chat.message.list", { conversation: space, ...(thread ? { thread } : {}) }, who)).messages;
      const mention = (text: string, who: Headers, thread?: string) => ok<Message>("chat.message.send", {
        conversation: space, text: `@Mochi${channel} ${text}`, ...(thread ? { thread } : {}),
        mentions: [{ ref: { kind: "agent", id: mochi, resource: { workspace: "default", type: "chat.conversation", id: space } }, start: 0, length: `@Mochi${channel}`.length }],
      }, who);

      // HAT-79: Add two members within the 1s batch window -> ONE combined welcome message with rules & start-here text.
      await ok("chat.member.add", { conversation: space, people: [id("bob")] }, ada);
      await ok("chat.member.add", { conversation: space, people: [id("mei")] }, ada);
      const welcome = await until(async () => {
        const list = await messages(ada);
        return list.find((m) => m.sender.kind === "app" && m.text.includes("Welcome to Platform!"));
      }, "batched welcome message");
      assert.match(welcome.text, new RegExp(id("bob")));
      assert.match(welcome.text, new RegExp(id("mei")));
      assert.match(welcome.text, /No vendor promotions/);
      assert.match(welcome.text, /Check the pinned release calendar first\./);
      // Still only ONE welcome message for both joins.
      assert.equal((await messages(ada)).filter((m) => m.sender.kind === "app" && m.text.includes("Welcome to Platform!")).length, 1);

      // HAT-80: Join approval + directory-grounded advice visible to managers only + guarded auto-admit when set to free.
      assert.equal((await refused("chat.conversation.join", { conversation: space }, lee)).code, "forbidden");
      const reqRes = await ok<{ admitted: boolean; request?: RequestView }>("chat.join.request", { conversation: space, message: "Joining Platform" }, lee);
      assert.equal(reqRes.admitted, false);
      assert.ok(reqRes.request);
      assert.equal(reqRes.request.shown?.advice, undefined, "requester must not see private manager advice");

      const mgrWaiting = await ok<RequestView[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, ada);
      const joinReq = mgrWaiting.find((r) => r.id === reqRes.request!.id);
      assert.ok(joinReq);
      assert.equal(joinReq.shown?.advice?.fit, "matches");
      assert.match(joinReq.shown?.advice?.summary ?? "", new RegExp(`Engineering ${channel}`));

      // Decisions on requests are always made by a person signed in over HTTP, never over MCP (AGP-033, AGP-035).
      if (channel === "mcp") {
        assert.equal((await refused("workspace.request.decide", { id: joinReq.id, decision: "approve" }, ada)).code, "unsupported");
      }
      await httpOk("workspace.request.decide", { id: joinReq.id, decision: "approve" }, ada);
      assert.equal((await ok<{ id: string }>("chat.conversation.get", { conversation: space }, lee)).id, space);

      // Now move chat.join.admit to "free" and verify Lee (in Engineering) is auto-admitted while Nina (not in Engineering) still waits for managers!
      const beforeAdmit = await ok<{ agent: { revision: number } }>("chat.agent.get", { conversation: space }, ada);
      await ok("chat.agent.update", {
        conversation: space, revision: beforeAdmit.agent.revision,
        actRules: [{ capability: "chat.join.admit", ruling: "free" }],
      }, ada);
      await ok("chat.member.remove", { conversation: space, user: id("lee") }, ada);
      const autoAdmit = await ok<{ admitted: boolean; request?: RequestView }>("chat.join.request", { conversation: space }, lee);
      assert.equal(autoAdmit.admitted, true);
      assert.equal(autoAdmit.request, undefined);

      const ninaReq = await ok<{ admitted: boolean; request?: RequestView }>("chat.join.request", { conversation: space, message: "May I join?" }, nina);
      assert.equal(ninaReq.admitted, false);
      assert.ok(ninaReq.request);
      const ninaForMgr = (await ok<RequestView[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, ada)).find((r) => r.id === ninaReq.request!.id);
      assert.equal(ninaForMgr?.shown?.advice?.fit, "outside");

      // HAT-81: Duplicate question links earlier answered thread (AX2-safe) and off-topic question suggests Billing once.
      const earlier = await ok<Message>("chat.message.send", { conversation: space, text: "How do we rotate staging database credentials?" }, grace);
      await ok("chat.message.send", { conversation: space, thread: earlier.id, text: "Use pnpm db:rotate-staging from the ops repo." }, bob);

      const dupAsked = await mention("how do we rotate staging database credentials?", bob);
      const dupReply = await until(async () => (await messages(bob, dupAsked.id)).find((m) => m.sender.kind === "app"), "duplicate link reply");
      assert.match(dupReply.text, new RegExp(earlier.id));

      // Off-topic question routed to Billing once per thread.
      const offTopic = await mention("where do we send quarterly customer invoices?", grace);
      const routeReply = await until(async () => (await messages(grace, offTopic.id)).find((m) => m.sender.kind === "app"), "off-topic route reply");
      assert.match(routeReply.text, new RegExp(`Billing ${channel}`));

      // Wait for Lee's delayed welcome batch from HAT-80 to settle before snapshotting public message count in HAT-82.
      await until(async () => {
        const list = await messages(ada);
        const welcomedLee = list.some((m) => m.sender.kind === "app" && m.text.includes("Welcome to Platform!") && m.text.includes(id("lee")));
        return welcomedLee && (await database.chat.pendingWelcomes("default", space)).length === 0;
      }, "Lee welcome settled");

      // HAT-82: Rule violation flagged privately to managers; nothing posted publicly, nothing removed; non-manager refused.
      const countBeforeFlag = (await messages(ada)).length;
      const violation = await ok<Message>("chat.message.send", { conversation: space, text: "Check out our unsolicited vendor promotions!" }, bob);
      const flag = await until(async () => {
        const listed = await ok<{ flags: FlagView[] }>("chat.flag.list", { conversation: space }, ada);
        return listed.flags.find((entry) => entry.message === violation.id);
      }, "private rule violation flag");
      assert.equal(flag.state, "open");
      assert.equal((await messages(ada)).length, countBeforeFlag + 1, "nothing posted publicly");
      assert.equal((await refused("chat.flag.list", { conversation: space }, grace)).code, "forbidden");
      assert.equal((await refused("chat.flag.resolve", { conversation: space, flag: flag.id, action: "dismiss" }, grace)).code, "forbidden");
      const resolvedFlag = await ok<{ flag: FlagView }>("chat.flag.resolve", { conversation: space, flag: flag.id, action: "acknowledge" }, ada);
      assert.equal(resolvedFlag.flag.state, "acknowledged");

      // HAT-83: Permanent never-list refused; agent proposes pinning decision -> manager approves -> pinned;
      // setting pin to "free" pins directly -> undoable from identity.activity.undo!
      const beforeNever = await ok<{ agent: { revision: number } }>("chat.agent.get", { conversation: space }, ada);
      assert.equal((await refused("chat.agent.update", {
        conversation: space, revision: beforeNever.agent.revision,
        actRules: [{ capability: "chat.member.remove", ruling: "free" }],
      }, ada)).code, "invalid_input");

      const dec1 = await ok<Message>("chat.message.send", { conversation: space, text: "Decision: release freezes start every Friday at 15:00." }, grace);
      const pinReq = await until(async () => {
        const waiting = await ok<RequestView[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, ada);
        return waiting.find((r) => r.kind === "confirmation" && r.capability === "chat.message.pin" && r.resource?.id === dec1.id);
      }, "agent pin proposal");
      await httpOk("workspace.request.decide", { id: pinReq.id, decision: "approve" }, ada);
      await until(async () => {
        const listed = await ok<{ pins: PinView[] }>("chat.pin.list", { conversation: space }, ada);
        return listed.pins.some((pin) => pin.message === dec1.id);
      }, "approved pin applied");

      // Set chat.message.pin to "free" -> next decision pins directly -> then undo it from identity.activity.undo!
      const beforePinFree = await ok<{ agent: { revision: number } }>("chat.agent.get", { conversation: space }, ada);
      await ok("chat.agent.update", {
        conversation: space, revision: beforePinFree.agent.revision,
        actRules: [{ capability: "chat.message.pin", ruling: "free" }],
      }, ada);
      const dec2 = await ok<Message>("chat.message.send", { conversation: space, text: "Decision: weekly triage moves to Tuesday mornings." }, grace);
      await until(async () => {
        const listed = await ok<{ pins: PinView[] }>("chat.pin.list", { conversation: space }, ada);
        return listed.pins.some((pin) => pin.message === dec2.id);
      }, "direct agent pin");

      // Verify identity.activity.list records the agent's pin and identity.activity.undo unpins it (HAT-83)!
      const activity = await httpOk<{ tasks: ActivityTask[] }>("identity.activity.list", { limit: 50 }, ada);
      const allSteps = activity.tasks.flatMap((task) => task.steps);
      const pinRecord = allSteps.find((step) => step.capability === "chat.message.pin" && step.outcome === "done" && step.undo?.available);
      assert.ok(pinRecord, `expected undoable chat.message.pin activity step in ${JSON.stringify(allSteps.slice(0, 10))}`);
      assert.equal(pinRecord.undo?.capability, "chat.message.unpin");
      await httpOk("identity.activity.undo", { operation: pinRecord.operation }, ada);
      const pinsAfterUndo = await ok<{ pins: PinView[] }>("chat.pin.list", { conversation: space }, ada);
      assert.ok(!pinsAfterUndo.pins.some((pin) => pin.message === dec2.id), "agent pin undone from activity log");

      // AGH-226 & AGH-227: Inactive member scan proposes to managers only; non-manager refused; manager decides removal.
      // Backdate Mei's joined_at by 120 days in the DB so Mei crosses the 90-day inactivity threshold cleanly.
      const oldAt = Date.now() - 120 * 86_400_000;
      const meiMember = await database.chat.member("default", space, id("mei"));
      assert.ok(meiMember);
      await database.chat.putMember({ ...meiMember, addedAt: oldAt });

      assert.equal((await refused("chat.inactive.scan", { conversation: space }, grace)).code, "forbidden");
      assert.equal((await refused("chat.inactive.list", { conversation: space }, grace)).code, "forbidden");
      const scanned = await ok<{ thresholdDays: number; proposed: number; proposals: InactiveView[] }>("chat.inactive.scan", { conversation: space }, ada);
      assert.equal(scanned.thresholdDays, 90);
      const meiProp = scanned.proposals.find((p) => p.user === id("mei") && p.state === "proposed");
      assert.ok(meiProp, "inactive member Mei proposed to managers");
      // Mei is still a member until a manager decides in person!
      assert.equal((await ok<{ id: string }>("chat.conversation.get", { conversation: space }, mei)).id, space);
      const decided = await ok<{ proposal: InactiveView }>("chat.inactive.decide", { conversation: space, proposal: meiProp.id, decision: "remove" }, ada);
      assert.equal(decided.proposal.state, "removed");
      // Bob is no longer in the space; Mei remains -> Mei was removed above!
      assert.equal((await refused("chat.conversation.get", { conversation: space }, mei)).code, "not_found");

      // B1/B2/B5 full-stack regressions on SQLite & PostgreSQL:
      // B1: invisible private space cannot be attached to relatedSpaces.
      const secretSpace = (await ok<{ id: string }>("chat.conversation.create", {
        kind: "space", name: `Secret ${channel}`, discoverable: false, people: [],
      }, grace)).id;
      const revNow = (await ok<{ agent: { revision: number } }>("chat.agent.get", { conversation: space }, ada)).agent.revision;
      assert.equal((await refused("chat.agent.update", {
        conversation: space, revision: revNow, relatedSpaces: [{ topic: "secret", conversation: secretSpace }],
      }, ada)).code, "not_found");

      // B5: manager added with history: none gets not_found on pre-join unpin & resolveFlag.
      const preFlag = await ok<Message>("chat.message.send", { conversation: space, text: "Unsolicited vendor promotions here!" }, grace);
      const openFlag = await until(async () => {
        const listed = await ok<{ flags: FlagView[] }>("chat.flag.list", { conversation: space }, ada);
        return listed.flags.find((entry) => entry.message === preFlag.id && entry.state === "open");
      }, "pre-join open flag for B5");
      await ok("chat.member.add", { conversation: space, people: [id("mei")], history: { mode: "none" } }, ada);
      await ok("chat.member.update", { conversation: space, user: id("mei"), role: "manager" }, ada);
      assert.equal((await refused("chat.message.unpin", { conversation: space, message: dec1.id }, mei)).code, "not_found");
      assert.equal((await refused("chat.flag.resolve", { conversation: space, flag: openFlag.id, action: "dismiss" }, mei)).code, "not_found");

      // B2: making space non-discoverable before approving Nina's pending join request fails precondition_failed and leaves request waiting.
      await ok("chat.conversation.update", { conversation: space, discoverable: false }, ada);
      const b2Approve = await server.capability("workspace.request.decide", { id: ninaReq.request!.id, decision: "approve" }, ada);
      assert.equal(b2Approve.status, 412, JSON.stringify(b2Approve.body));
      const ninaStillWaiting = (await ok<RequestView[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, ada)).find((r) => r.id === ninaReq.request!.id);
      assert.equal(ninaStillWaiting?.state, "waiting");
    });
  });
}
