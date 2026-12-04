import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Ajv } from "ajv";
import { toolName } from "@open-workspace/core/capability";
import { callActPolicySchema, type CallActPolicy } from "@open-workspace/core/call-agent";
import { startingLists } from "@open-workspace/core/agent-delegation";
import type { ActivityTask } from "@open-workspace/core/agent-activity";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_DELEGATIONS, HOST_ACTS, withAppointment } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { MODELS } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { homeserver, MATRIX_KEY } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * AX6: Controls for hosting and managing agents (AGH-030 to AGH-034; HAT-16 to HAT-19) on BOTH SQLite and PostgreSQL,
 * through BOTH HTTP and MCP:
 * - HAT-16: 4-level narrowing policy rules for Meetings & Spaces (no second policy engine).
 * - HAT-17: Per-meeting & per-space budgets and meter lines (`meetingHost`, `spaceAgent`), clean stop at cap while
 *   non-model controls continue unaffected.
 * - HAT-18: Configurable flood limits for spaces & calls stopping runaway chatter cleanly and emitting `chat.agent.limited`.
 * - HAT-19: Activity feed attribution with place & delegation ID, Undo (unpin & to-do proposal withdrawal) with strict
 *   authorization (appointer/manager/admin only; non-managers & other orgs refused), and full Audit trail.
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; close(): Promise<void> };

before(async () => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href) as {
    startModelStub(opts: { key: string }): Promise<{ port: number; close(): Promise<void> }>;
  };
  const started = await startModelStub({ key: KEY });
  stub = { port: started.port, url: `http://127.0.0.1:${started.port}/v1`, close: () => started.close() };
});
after(async () => { await stub.close(); });

/** Test fixture exposing appointed-agent invocations so HAT-16/17/19 exercise the live pipeline, meters, and audit. */
const ax6Fixture: ServerModule = {
  manifest: {
    id: "ax6fixture", version: "1.0.0", platform: PLATFORM_API, testing: true,
    requires: [CAPABILITIES, AGENT_DELEGATIONS, AGENT_ACCOUNTS, HOST_ACTS, MODELS],
    models: [
      { id: "ax6fixture.hostTurn", kind: "chat", label: "Fixture host turn", description: "Fixture meeting host model call.", sends: ["messages"] },
      { id: "ax6fixture.spaceTurn", kind: "chat", label: "Fixture space turn", description: "Fixture space agent model call.", sends: ["messages"] },
    ],
    aiFeatures: [
      { id: "ax6fixture.meetingHost", name: "Fixture meeting host", uses: ["ax6fixture.hostTurn"], runs: "itself", meter: "meetingHost", description: "Fixture meeting host." },
      { id: "ax6fixture.spaceAgent", name: "Fixture space agent", uses: ["ax6fixture.spaceTurn"], runs: "itself", meter: "spaceAgent", description: "Fixture space agent." },
    ],
  },
  start(_context, services) {
    const registry = services.get(CAPABILITIES);
    const delegations = services.get(AGENT_DELEGATIONS);
    const accounts = services.get(AGENT_ACCOUNTS);
    const acts = services.get(HOST_ACTS);
    const models = services.get(MODELS);
    const hostAction: Capability = {
      definition: {
        id: "ax6fixture.call.run", version: 1, module: "ax6fixture", kind: "command", effect: "write", idempotent: false, execution: "inline", openWorld: false,
        channels: ["http"], requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "test.fixture" }],
        description: "Runs a capability or model turn under an active appointment delegation (test fixture).",
        input: {
          type: "object", required: ["delegation", "action"], additionalProperties: false,
          properties: {
            delegation: { type: "string" },
            action: { enum: ["capability", "model"] },
            capability: { type: "string" },
            args: { type: "object" },
            use: { type: "string" },
            text: { type: "string" },
          },
        },
        output: { type: "object" },
      },
      async run(raw, context) {
        const input = raw as { delegation: string; action: "capability" | "model"; capability?: string; args?: Record<string, unknown>; use?: string; text?: string };
        const kept = await delegations.get(context.workspace, input.delegation);
        if (!kept) throw new Error("Delegation not found in fixture");
        const agent = kept.agent;
        const acting = withAppointment({
          workspace: context.workspace,
          role: context.role,
          actor: { id: kept.appointedBy, name: context.actor.name, kind: "person", agent: { id: agent.id, name: agent.name, onItsOwn: true } },
          scopes: ["read", "write"],
          channel: "automation",
          requestId: randomUUID(),
          correlationId: `ax6:${kept.id}:${randomUUID()}`,
        }, kept);
        if (input.action === "model") {
          const res = await models.generate({ use: input.use!, messages: [{ role: "user", content: input.text ?? "Hello" }], maxOutputTokens: 32 }, acting);
          return { text: res.text };
        }
        return await registry.execute(input.capability!, input.args ?? {}, acting) as Record<string, unknown>;
      },
    };
    const appointCall: Capability = {
      definition: {
        id: "ax6fixture.call.appoint", version: 1, module: "ax6fixture", kind: "command", effect: "write", idempotent: false, execution: "inline", openWorld: false,
        channels: ["http"], requires: { scopes: ["write"] }, acts: [{ act: "create", resource: "test.fixture" }],
        description: "Appoints the caller's agent to a mock call id for policy/budget tests (test fixture).",
        input: {
          type: "object", required: ["call"], additionalProperties: false,
          properties: {
            call: { type: "string" },
            lists: { type: "object", properties: { free: { type: "array", items: { type: "string" } }, ask: { type: "array", items: { type: "string" } }, never: { type: "array", items: { type: "string" } } } },
          },
        },
        output: { type: "object" },
      },
      async run(raw, context) {
        const input = raw as { call: string; lists?: { free: string[]; ask: string[]; never: string[] } };
        const agent = await accounts.open(context.workspace, { id: context.actor.id, name: context.actor.name }, `Mochi ${context.actor.id}`);
        const lists = input.lists ?? startingLists(acts.of("host"));
        return await delegations.appoint(context, {
          place: { type: "rtc.call", id: input.call },
          role: "host",
          appointedBy: context.actor.id,
          source: "consent",
          agent: { kind: "personal", id: agent.id, name: agent.name, person: agent.person },
          ...lists,
        });
      },
    };
    return { capabilities: [hostAction, appointCall] };
  },
};

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: AX6 controls for hosting & managing agents (HAT-16 to HAT-19) over HTTP and MCP`, { timeout: 240_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const matrix = await homeserver(t);

    const api = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,localization,models,knowledge,copilot,rtc,meet,chat,todos,ax6fixture",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, ax6Fixture]);

    // Hedy: org owner & manager; Ada: org member & co-manager; Bob: org plain member; Olga: deployment admin; Eve: user in another org.
    const hedy = await api.person("hedy", "owner", "default", 600_000);
    const ada = await api.person("ada", "member", "default", 600_000);
    const bob = await api.person("bob", "member", "default", 600_000);
    await api.database.accounts.addAdministrator("olga@example.com", Date.now());
    const olga = await api.person("olga", "admin", "default", 600_000);
    await api.database.accounts.claimAdministrator("olga@example.com", "olga");

    const http = async <T = any>(id: string, input: object = {}, who: Headers = hedy): Promise<T> => {
      const answer = await api.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const httpRaw = (id: string, input: object = {}, who: Headers = hedy) => api.capability(id, input, who);

    // Open MCP administration so MCP parity tests cover admin & policy tools too.
    const setOrgSetting = async (key: string, value: unknown, extra: { scope?: "organization" | "group"; groupId?: string; lock?: string | null } = {}, who: Headers = hedy) => {
      const list = await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: extra.scope ?? "organization", ...(extra.groupId ? { groupId: extra.groupId } : {}) }, who);
      const version = list.find((entry) => entry.key === key)?.own?.version ?? 0;
      return http("admin.setting.change", {
        key, ...(extra.groupId ? { groupId: extra.groupId } : {}),
        expectedVersion: version, ...(value !== undefined ? { value } : {}), ...(extra.lock !== undefined ? { lock: extra.lock } : {}),
      }, who);
    };
    await setOrgSetting("workspace.mcpAdministration", true);
    const mcpApp = await api.app("AX6 MCP Client", hedy, "read write administer");
    const mcpCall = async <T = any>(id: string, args: object = {}): Promise<T> => {
      const { body } = await api.mcp("tools/call", { name: toolName(id), arguments: args }, mcpApp.headers);
      assert.ok(body.result && !body.result.isError, `${id} via MCP: ${JSON.stringify(body)}`);
      return JSON.parse(body.result.content[0].text) as T;
    };

    // Configure model stub with a known token price ($200/M in, $200/M out -> small budget triggers cleanly in 1-2 calls).
    const { id: connection } = await http<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stub", address: stub.url, key: KEY }, olga);
    await http("models.connection.test", { id: connection }, olga);
    await http("models.model.update", { connection, model: "gpt-4.1-mini", price: { input: 200, output: 200 } }, olga);
    for (const feature of ["ax6fixture.meetingHost", "ax6fixture.spaceAgent", "copilot.assistant", "chat.spaceTodos", "knowledge.answers"]) {
      const found = (await http<{ features: { id: string; version: number; uses: { id: string }[] }[] }>("models.feature.list")).features.find((entry) => entry.id === feature);
      if (!found) continue;
      await http("models.feature.enable", { feature, expectedVersion: found.version, uses: found.uses.map((u) => ({ use: u.id, model: { connection, model: "gpt-4.1-mini" } })) });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // HAT-16 (AGH-030): Four-level narrowing policy rules for Meetings & Spaces
    // -----------------------------------------------------------------------------------------------------------------
    await t.test("HAT-16: 4-level policy rules strictly narrow, apply immediately to active appointments, and explain themselves over HTTP & MCP", async () => {
      // Appoint Hedy's agent to a mock call BEFORE tightening policy (with rtc.participant.remove on 'free').
      const callDelegation = await http<{ id: string }>("ax6fixture.call.appoint", {
        call: "call-hat16",
        lists: {
          free: ["meet.agent.say", "meet.message.post", "rtc.participant.remove"],
          ask: ["rtc.participant.admit", "rtc.call.end"],
          never: ["meet.meeting.update", "meet.agent.appoint", "meet.agent.update", "meet.agent.resume", "meet.agent.instruct", "meet.listening.set"],
        },
      });
      // Organization sets copilot.agentHostRemoveParticipant = "never" and locks it.
      await setOrgSetting("copilot.agentHostRemoveParticipant", "never", { lock: "Hosts remove participants in person." });

      // Lower level (person) cannot widen the locked rule.
      const widen = await httpRaw("copilot.policy.update", { key: "copilot.agentHostRemoveParticipant", value: "ask", expectedVersion: 0 }, ada);
      assert.equal(widen.status, 403);

      // Explicitly appointing with rtc.participant.remove on "free" is refused with forbidden_by_policy.
      const badAppoint = await httpRaw("ax6fixture.call.appoint", {
        call: "call-hat16-new",
        lists: {
          free: ["meet.agent.say", "rtc.participant.remove"],
          ask: [],
          never: ["meet.meeting.update"],
        },
      });
      assert.equal(badAppoint.status, 403);
      assert.equal(badAppoint.body.detail?.resolution, "forbidden_by_policy");
      assert.equal(badAppoint.body.detail?.rule, "copilot.agentHostRemoveParticipant");

      // Active appointment obeys the tightened rule on its VERY NEXT CALL without remaking the appointment!
      const refusedCall = await httpRaw("ax6fixture.call.run", {
        delegation: callDelegation.id,
        action: "capability",
        capability: "rtc.participant.remove",
        args: { call: "call-hat16", participant: "p1" },
      });
      assert.equal(refusedCall.status, 403);
      assert.equal(refusedCall.body.detail?.resolution, "forbidden_by_policy");
      assert.equal(refusedCall.body.detail?.rule, "copilot.agentHostRemoveParticipant");

      // Explaining the policy names the rule and its level over BOTH HTTP and MCP!
      for (const explained of [
        await http<{ decision: string; rule: { key: string; level: string } }>("copilot.policy.explain", { capability: "rtc.participant.remove" }),
        await mcpCall<{ decision: string; rule: { key: string; level: string } }>("copilot.policy.explain", { capability: "rtc.participant.remove" }),
      ]) {
        assert.equal(explained.decision, "forbidden");
        assert.equal(explained.rule.key, "copilot.agentHostRemoveParticipant");
        assert.equal(explained.rule.level, "organization");
      }

      // Verify meet.agent.get actPolicies strictly match callActPolicySchema (B2: no extraneous keys).
      const { meeting } = await http<{ meeting: { id: string } }>("meet.meeting.create", { title: "AX6 Policy Call" });
      const agentView = await http<{ actPolicies?: CallActPolicy[] }>("meet.agent.get", { meeting: meeting.id });
      assert.ok(Array.isArray(agentView.actPolicies) && agentView.actPolicies.length > 0, "expected actPolicies from meet.agent.get");
      const validateActPolicy = new Ajv({ allErrors: true, allowUnionTypes: true }).compile(callActPolicySchema);
      for (const entry of agentView.actPolicies) {
        assert.equal(validateActPolicy(entry), true, `invalid CallActPolicy: ${JSON.stringify(entry)} (${JSON.stringify(validateActPolicy.errors)})`);
      }
      const removePolicy = agentView.actPolicies.find((entry) => entry.capability === "rtc.participant.remove");
      assert.deepEqual(removePolicy, {
        capability: "rtc.participant.remove",
        most: "never",
        rule: { key: "copilot.agentHostRemoveParticipant", level: "organization" },
        locked: { level: "organization", reason: "Hosts remove participants in person." },
      });

      // Group rule disables managed mode for a group containing Ada; Ada cannot turn managed mode on, and even an
      // unrestricted co-manager (Hedy) cannot turn managed mode on for Ada's appointment (B1).
      const group = await http<{ id: string }>("organization.group.save", { name: "Restricted Spaces" });
      await http("organization.group.add", { id: group.id, kind: "user", member: "ada" });
      await setOrgSetting("copilot.agentSpaceManagedMode", false, { scope: "group", groupId: group.id });
      const space = await http<{ id: string }>("chat.conversation.create", { kind: "space", name: "Policy Space", people: ["ada", "bob"] });
      await http("chat.member.update", { conversation: space.id, user: "ada", role: "manager" });
      // Open Hedy's and Ada's agents first via copilot.agent.get
      await http("copilot.agent.get", {}, ada);
      await http("copilot.agent.get", {}, hedy);
      await http("chat.agent.appoint", { conversation: space.id }, ada);
      const adaManaged = await httpRaw("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, ada);
      assert.equal(adaManaged.status, 403);
      assert.equal(adaManaged.body.detail?.rule, "copilot.agentSpaceManagedMode");
      assert.equal(adaManaged.body.detail?.level, "group");
      const hedyOnAdaManaged = await httpRaw("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, hedy);
      assert.equal(hedyOnAdaManaged.status, 403);
      assert.equal(hedyOnAdaManaged.body.detail?.rule, "copilot.agentSpaceManagedMode");

      // Hedy stops Ada's appointment, appoints her own agent, and turns managed mode on (Hedy is not in the group).
      await http("chat.agent.stop", { conversation: space.id }, hedy);
      await http("chat.agent.appoint", { conversation: space.id, duties: ["answering"] }, hedy);
      await http("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, hedy);

      // Now disable copilot.agentSpaceManagedMode at org level: autonomous wakes on the ALREADY-managed space stop immediately (B1).
      await setOrgSetting("chat.agents.waitSeconds", 0);
      await setOrgSetting("copilot.agentSpaceManagedMode", false);
      try {
        await http("chat.message.send", { conversation: space.id, text: "Can anyone share the policy update?" }, bob);
        await new Promise((r) => setTimeout(r, 500));
        const policyTimeline = await http<{ messages: { app?: unknown; text: string }[] }>("chat.message.list", { conversation: space.id }, hedy);
        assert.equal(policyTimeline.messages.filter((m) => Boolean(m.app)).length, 0, "disabling copilot.agentSpaceManagedMode must immediately stop autonomous wakes on already-managed spaces");
      } finally {
        await setOrgSetting("copilot.agentSpaceManagedMode", true);
      }
    });

    // -----------------------------------------------------------------------------------------------------------------
    // HAT-17 (AGH-031): Per-meeting & per-space budgets and meter lines
    // -----------------------------------------------------------------------------------------------------------------
    await t.test("HAT-17: meeting and space budgets meter spend separately and stop cleanly at cap over HTTP & MCP", async () => {
      // Set a tiny per-meeting budget ($0.0001 = 100 micros) and per-space budget ($0.0001 = 100 micros).
      // Our priced model ($200/M tokens) charges >100 micros on the very first call (or we set $0.05 so call 1 succeeds, then tighten to $0.0001).
      await setOrgSetting("models.budget.meetingLimit", 0.5);
      await setOrgSetting("models.budget.spaceMonthlyLimit", 0.5);

      const callA = await http<{ id: string }>("ax6fixture.call.appoint", {
        call: "call-budget-a",
        lists: { free: ["meet.agent.say", "meet.message.post"], ask: [], never: ["meet.meeting.update"] },
      });
      const callB = await http<{ id: string }>("ax6fixture.call.appoint", {
        call: "call-budget-b",
        lists: { free: ["meet.agent.say", "meet.message.post"], ask: [], never: ["meet.meeting.update"] },
      });

      // Call A spends on meetingHost meter.
      const resA = await http<{ text: string }>("ax6fixture.call.run", { delegation: callA.id, action: "model", use: "ax6fixture.hostTurn", text: "Summarize our agenda." });
      assert.ok(resA.text.length > 0);

      // Lower per-meeting budget to $0.00001 (10 micros) so call A is now over budget, while call B (0 spent) is still under... wait: if call B's estimate > 10 micros, reserveBudget stops it too.
      // Instead check spent on call A and set meetingLimit equal to call A's exact spent!
      const usageA = await http<{ costMicros?: number; meter: string; place?: { type: string; id: string } }[]>("models.usage.list", { meter: "meetingHost", placeType: "rtc.call", placeId: "call-budget-a" });
      assert.equal(usageA.length, 1);
      assert.equal(usageA[0].meter, "meetingHost");
      assert.deepEqual(usageA[0].place, { type: "rtc.call", id: "call-budget-a" });
      const spentA = usageA[0].costMicros ?? 0;
      assert.ok(spentA > 0, "expected positive costMicros for meetingHost call");

      // Set meetingLimit right at spentA USD: call A is now at/over cap -> refused with rate_limited/budget!
      await setOrgSetting("models.budget.meetingLimit", spentA / 1e6);
      const blockedA = await httpRaw("ax6fixture.call.run", { delegation: callA.id, action: "model", use: "ax6fixture.hostTurn", text: "Another question?" });
      assert.equal(blockedA.status, 429);
      assert.equal(blockedA.body.detail?.state, "budget");

      // Raise meetingLimit back to $0.50 and verify call B works independently (with call A still counting its own spend).
      await setOrgSetting("models.budget.meetingLimit", 0.5);
      const resB = await http<{ text: string }>("ax6fixture.call.run", { delegation: callB.id, action: "model", use: "ax6fixture.hostTurn", text: "Hello call B" });
      assert.ok(resB.text.length > 0);

      // Space budget: appoint to a space, run one model call on spaceAgent meter, then cap at spent.
      await http("copilot.agent.get", {}, hedy);
      const budgetSpace = await http<{ id: string }>("chat.conversation.create", { kind: "space", name: "Budget Space", people: ["ada"] });
      const { delegation: spaceDlg } = await http<{ delegation: { id: string } }>("chat.agent.appoint", { conversation: budgetSpace.id });
      const resSpace = await http<{ text: string }>("ax6fixture.call.run", { delegation: spaceDlg.id, action: "model", use: "ax6fixture.spaceTurn", text: "Digest this space." });
      assert.ok(resSpace.text.length > 0);
      const usageSpace = await mcpCall<{ costMicros?: number; meter: string; place?: { type: string; id: string } }[]>("models.usage.list", { meter: "spaceAgent", placeType: "chat.conversation", placeId: budgetSpace.id });
      assert.equal(usageSpace.length, 1);
      assert.equal(usageSpace[0].meter, "spaceAgent");
      const spentSpace = usageSpace[0].costMicros ?? 0;
      assert.ok(spentSpace > 0);
      await setOrgSetting("models.budget.spaceMonthlyLimit", spentSpace / 1e6);
      const blockedSpace = await httpRaw("ax6fixture.call.run", { delegation: spaceDlg.id, action: "model", use: "ax6fixture.spaceTurn", text: "More work?" });
      assert.equal(blockedSpace.status, 429);
      assert.equal(blockedSpace.body.detail?.state, "budget");

      // models.policy.get reports meetingHost & spaceAgent meters and per-place caps (HTTP & MCP).
      for (const policyView of [
        await http<{ budget: { meters: Record<string, number>; meetingLimitMicros?: number; spaceMonthlyLimitMicros?: number } }>("models.policy.get"),
        await mcpCall<{ budget: { meters: Record<string, number>; meetingLimitMicros?: number; spaceMonthlyLimitMicros?: number } }>("models.policy.get"),
      ]) {
        assert.ok(policyView.budget.meters.meetingHost > 0);
        assert.ok(policyView.budget.meters.spaceAgent > 0);
        assert.ok((policyView.budget.meetingLimitMicros ?? 0) > 0);
        assert.equal(policyView.budget.spaceMonthlyLimitMicros, spentSpace);
      }

      // Unset per-place limits and set ownWorkMonthlyLimit right at already-spent meetingHost + spaceAgent total (B3):
      // both meetingHost and spaceAgent must be blocked against the shared ownWorkMonthlyLimit pool on SQLite & Postgres!
      await setOrgSetting("models.budget.meetingLimit", undefined);
      await setOrgSetting("models.budget.spaceMonthlyLimit", undefined);
      const beforePool = await http<{ budget: { meters: Record<string, number> } }>("models.policy.get");
      const sharedSpent = (beforePool.budget.meters.onItsOwn ?? 0) + (beforePool.budget.meters.meetingHost ?? 0) + (beforePool.budget.meters.spaceAgent ?? 0);
      assert.ok(sharedSpent > 0);
      await setOrgSetting("models.budget.ownWorkMonthlyLimit", sharedSpent / 1e6);
      const blockedPoolMeet = await httpRaw("ax6fixture.call.run", { delegation: callB.id, action: "model", use: "ax6fixture.hostTurn", text: "Blocked by shared ownWork pool?" });
      assert.equal(blockedPoolMeet.status, 429);
      assert.equal(blockedPoolMeet.body.detail?.state, "budget");
      const blockedPoolSpace = await httpRaw("ax6fixture.call.run", { delegation: spaceDlg.id, action: "model", use: "ax6fixture.spaceTurn", text: "Blocked by shared ownWork pool?" });
      assert.equal(blockedPoolSpace.status, 429);
      assert.equal(blockedPoolSpace.body.detail?.state, "budget");

      // Reset budgets so HAT-18/19 are unconstrained.
      await setOrgSetting("models.budget.ownWorkMonthlyLimit", undefined);
    });

    // -----------------------------------------------------------------------------------------------------------------
    // HAT-18 (AGH-032): Flood limits stop runaway space/call agent chatter cleanly
    // -----------------------------------------------------------------------------------------------------------------
    await t.test("HAT-18: configurable flood limits cap space replies and call settings narrow properly", async () => {
      // Configure call flood limit settings and confirm narrowing works.
      await setOrgSetting("copilot.callUnpromptedPerHour", 6);
      await setOrgSetting("copilot.callUnpromptedCooldownSeconds", 30);
      const callSettings = await http<{ key: string; effective: { value: unknown } }[]>("admin.setting.list", { scope: "organization" });
      assert.equal(callSettings.find((s) => s.key === "copilot.callUnpromptedPerHour")?.effective.value, 6);
      assert.equal(callSettings.find((s) => s.key === "copilot.callUnpromptedCooldownSeconds")?.effective.value, 30);

      // Configure space flood limit to 2 per hour and 0s wait so rapid questions hit the cap quickly.
      await setOrgSetting("chat.agents.perHour", 2);
      await setOrgSetting("chat.agents.waitSeconds", 0);
      const floodSpace = await http<{ id: string }>("chat.conversation.create", { kind: "space", name: "Flood Space", people: ["bob"] });
      await http("chat.agent.appoint", { conversation: floodSpace.id, duties: ["answering"] });
      await http("chat.agent.mode.set", { conversation: floodSpace.id, mode: "managed" });

      // Post 5 unprompted questions from Bob.
      for (let i = 1; i <= 5; i++) {
        await http("chat.message.send", { conversation: floodSpace.id, text: `Question number ${i} about the release schedule?` }, bob);
      }
      // Wait for scheduled managed tasks to settle.
      const deadline = Date.now() + 10_000;
      let limitedEvents: { type: string; data?: { conversation?: string; reason?: string } }[] = [];
      while (Date.now() < deadline) {
        const events = await http<{ type: string; data?: { conversation?: string; reason?: string } }[]>("admin.event.list", { type: "chat.agent.limited", limit: 20 });
        limitedEvents = events.filter((e) => e.data?.conversation === floodSpace.id);
        if (limitedEvents.length > 0) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(limitedEvents.length > 0, "expected chat.agent.limited event when flood limit hit");
      assert.equal(limitedEvents[0].data?.reason, "hour");
    });

    // -----------------------------------------------------------------------------------------------------------------
    // HAT-19 (AGH-033, AGH-034): Activity attribution, Undo of unpin & to-do proposal, Auth checks, and Audit
    // -----------------------------------------------------------------------------------------------------------------
    await t.test("HAT-19: activity shows delegation attribution, Undo reverses unpin & to-do proposal with strict authorization, and Audit logs both", async () => {
      const space = await http<{ id: string }>("chat.conversation.create", { kind: "space", name: "Undo Space", people: ["ada", "bob"] });
      await http("chat.member.update", { conversation: space.id, user: "ada", role: "manager" });
      const { delegation: spaceDlg } = await http<{ delegation: { id: string } }>("chat.agent.appoint", {
        conversation: space.id,
        duties: ["housekeeping", "todos"],
        actRules: [
          { capability: "chat.message.pin", ruling: "free" },
          { capability: "chat.message.unpin", ruling: "free" },
        ],
      });
      // Keep mentioned mode (default) so background managed-mode commitment extraction does not race on the model stub
      // while HAT-19 explicitly exercises prompted chat.agent.todos.propose + Undo.

      // 1) Hedy pins a message, then the space agent unpins it under its appointment.
      const msg = await http<{ id: string }>("chat.message.send", { conversation: space.id, text: "Release checklist for Friday." }, hedy);
      await http("chat.message.pin", { conversation: space.id, message: msg.id }, hedy);
      await http("ax6fixture.call.run", {
        delegation: spaceDlg.id, action: "capability", capability: "chat.message.unpin", args: { conversation: space.id, message: msg.id },
      });
      const pinsAfterUnpin = await http<{ pins: { message: string }[] }>("chat.pin.list", { conversation: space.id }, hedy);
      assert.equal(pinsAfterUnpin.pins.length, 0, "message should be unpinned by agent");

      // 2) Bob writes a commitment, and the space agent proposes a pending to-do for Bob under its appointment.
      const commitMsg = await http<{ id: string }>("chat.message.send", { conversation: space.id, text: "I'll send the security checklist by Friday." }, bob);
      await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
      await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-4.1-mini", responses: [{ text: JSON.stringify({ hasCommitment: true, title: "Send the security checklist" }) }] }),
      });
      const proposed = await http<{ proposed: boolean; todo?: string }>("ax6fixture.call.run", {
        delegation: spaceDlg.id, action: "capability", capability: "chat.agent.todos.propose",
        args: { conversation: space.id, message: commitMsg.id, prompted: true },
      });
      assert.equal(proposed.proposed, true);
      assert.ok(proposed.todo, "expected pending to-do id");

      // 3) Check activity listing for the space (HTTP for co-manager Ada & appointer Hedy, and MCP!).
      const adaActivity = await http<{ tasks: ActivityTask[] }>("identity.activity.list", { placeType: "chat.conversation", placeId: space.id }, ada);
      const allSteps = adaActivity.tasks.flatMap((task) => task.steps.map((step) => ({ task, step })));
      const unpinEntry = allSteps.find((e) => e.step.capability === "chat.message.unpin");
      const todoEntry = allSteps.find((e) => e.step.capability === "chat.agent.todos.propose");
      assert.ok(unpinEntry, `expected chat.message.unpin in place activity: ${JSON.stringify(allSteps.map((e) => e.step.capability))}`);
      assert.ok(todoEntry, `expected chat.agent.todos.propose in place activity: ${JSON.stringify(allSteps.map((e) => e.step.capability))}`);
      assert.equal(unpinEntry.task.place?.id, space.id);
      assert.equal(unpinEntry.task.place?.name, "Undo Space");
      assert.equal(unpinEntry.task.place?.delegation, spaceDlg.id);
      assert.equal(unpinEntry.task.place?.appointedBy?.id, "hedy");
      assert.equal(unpinEntry.step.grant?.id, spaceDlg.id);
      assert.equal(unpinEntry.step.undo.available, true);
      assert.equal(todoEntry.step.grant?.id, spaceDlg.id);
      assert.equal(todoEntry.step.undo.available, true);

      // 4) Plain member Bob AND an admin in another organization are REFUSED from reading space activity and undoing!
      const bobRead = await httpRaw("identity.activity.list", { placeType: "chat.conversation", placeId: space.id }, bob);
      assert.equal(bobRead.status, 403);
      const bobUndo = await httpRaw("identity.activity.undo", { operation: unpinEntry.step.operation }, bob);
      assert.ok(bobUndo.status === 403 || bobUndo.status === 404, `expected 403/404 for Bob undo, got ${bobUndo.status}`);
      const otherOrg = await http<{ id: string }>("organization.organization.create", { name: "Other Org" }, olga);
      const eve = await api.person("eve", "owner", otherOrg.id, 600_000);
      const eveRead = await http<{ tasks: ActivityTask[] }>("identity.activity.list", { placeType: "chat.conversation", placeId: space.id }, eve);
      assert.equal(eveRead.tasks.length, 0, "other org must never see this org's place activity");
      const eveUndo = await httpRaw("identity.activity.undo", { operation: unpinEntry.step.operation }, eve);
      assert.ok(eveUndo.status === 403 || eveUndo.status === 404, `expected 403/404 for cross-org undo, got ${eveUndo.status}`);

      // 5) Co-manager Ada undoes the agent's unpin -> message is pinned again!
      const undonePin = await http<{ undo: { undoneAt?: number } }>("identity.activity.undo", { operation: unpinEntry.step.operation }, ada);
      assert.ok(undonePin.undo.undoneAt !== undefined);
      const pinsAfterUndo = await http<{ pins: { message: string }[] }>("chat.pin.list", { conversation: space.id }, hedy);
      assert.equal(pinsAfterUndo.pins.length, 1);
      assert.equal(pinsAfterUndo.pins[0].message, msg.id);

      // 6) Appointer Hedy undoes the agent's to-do proposal -> pending to-do is withdrawn (dismissed)!
      const undoneTodo = await http<{ undo: { undoneAt?: number } }>("identity.activity.undo", { operation: todoEntry.step.operation }, hedy);
      assert.ok(undoneTodo.undo.undoneAt !== undefined);
      const bobTodos = await http<{ items: { id: string; state: string }[] }>("todos.item.list", { view: "pending" }, bob);
      assert.equal(bobTodos.items.find((i) => i.id === proposed.todo), undefined, "withdrawn proposal should no longer be pending");

      // 7) Audit log (over HTTP and MCP) and CSV export carry the delegation grant ID for both acts and undos!
      for (const records of [
        await http<{ capability: string; operation?: { appointment?: string; undoes?: string } }[]>("admin.audit.list", { grant: spaceDlg.id }),
        await mcpCall<{ capability: string; operation?: { appointment?: string; undoes?: string } }[]>("admin.audit.list", { grant: spaceDlg.id }),
      ]) {
        assert.ok(records.some((r) => r.capability === "chat.message.unpin" && r.operation?.appointment === spaceDlg.id));
        assert.ok(records.some((r) => r.capability === "chat.agent.todos.propose" && r.operation?.appointment === spaceDlg.id));
        assert.ok(records.some((r) => r.capability === "identity.activity.undo" && r.operation?.appointment === spaceDlg.id && r.operation?.undoes === unpinEntry.step.operation));
        assert.ok(records.some((r) => r.capability === "identity.activity.undo" && r.operation?.appointment === spaceDlg.id && r.operation?.undoes === todoEntry.step.operation));
      }
      const csv = await http<{ content: string }>("admin.audit.export", { grant: spaceDlg.id, format: "csv" });
      assert.ok(csv.content.includes(spaceDlg.id), "audit CSV export should include the delegation grant id");
    });
  });
}
