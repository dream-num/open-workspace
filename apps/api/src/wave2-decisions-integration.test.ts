import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Session } from "@open-workspace/core/api";
import {
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES,
  DECISION_CAPABILITIES,
  type DecisionOption,
  type DecisionRecord,
  type EvidenceItem,
} from "@open-workspace/core/decisions";
import {
  DECISION_OUTCOME_CAPABILITIES,
  type DecisionOutcomeLadderResult,
  type DecisionOutcomeStepView,
} from "@open-workspace/core/outcomes-stages";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Wave 2 Cross-Track Live Integration Suite (BP74 + BP77 + BP89 + BP90):
 * Verifies all 4 tracks wired together over LIVE ports on BOTH SQLite and PostgreSQL:
 *   1. BP74 `authorization.decisionRights.upsert` dynamically resolves `decider` (Carol) & `consulted` (Alice)
 *      via live `DECISION_RIGHTS_PORT` (matching `amount >= 10,000 USD`).
 *   2. BP90 `decisions.stance.propose` sends STRICTLY ONE Part K reminder (`decisions.stance.requested`)
 *      ONLY to dynamically resolved `consulted` (Alice) — zero to owner (Bob), decider (Carol), or bystander (Dave) —
 *      and renders Carol in the non-voting banner (`Stances inform the decision; <Carol> decides`).
 *   3. BP90 `decisions.stance.set` by Alice & Bob on the SAME proposal anchor mirrors LIVE into BP89
 *      `decisions.evidence.list` as TWO independent stances (`summary.independentCount === 2`, NOT collapsed!).
 *   4. BP77 `decisions.outcome.recordStep` & `decisions.outcome.withdrawStep` mirror LIVE into BP89
 *      `decisions.evidence.list` with bitemporal `knownAt` time travel (historical `knownAt` still sees
 *      `"accepted"` while live view sees the withdrawal reversal linked via `wasDerivedFrom`).
 */

let pg: TestPostgres | undefined;
after(async () => {
  await pg?.stop();
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`Wave 2 cross-track live integration (${engine}): BP74 rights -> BP90 propose/reminders/stances -> BP89 2 independent stances -> BP77 outcome ladder & bitemporal knownAt time travel`, { timeout: 90_000 }, async (t) => {
    let dbEnv: Record<string, string> = {};
    if (engine === "postgres") {
      pg ??= await startTestPostgres();
      dbEnv = {
        WORKSPACE_DATABASE: "postgres",
        WORKSPACE_DATABASE_URL: await pg.database(),
      };
    }

    const ws = await accountsServer(
      t,
      {
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "off",
        ...dbEnv,
      },
      installed,
    );

    const okHttp = async <T,>(capId: string, input: object = {}, headers: Headers = {}): Promise<T> => {
      const res = await ws.capability(capId, input, headers);
      assert.equal(res.status, 200, `${capId} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    // Provision workspace participants:
    //   - Bob (owner + admin): opens the decision and records a stance
    //   - Carol (member): dynamically resolved BP74 decider (NOT statically listed on the decision!)
    //   - Alice (member): dynamically resolved BP74 consulted reviewer (NOT statically listed on the decision!)
    //   - Dave (member): informed bystander (NOT consulted -> must receive 0 Part K stance reminders)
    const bob = await ws.person("bob-owner", "owner");
    await ws.database.accounts.addAdministrator("bob-owner@example.com", Date.now());
    await ws.database.accounts.claimAdministrator("bob-owner@example.com", "bob-owner");
    const carol = await ws.person("carol-decider", "member");
    const alice = await ws.person("alice-consulted", "member");
    const dave = await ws.person("dave-informed", "member");

    const bobSession = (await ws.call("GET", "/workspace-api/session", undefined, bob)).body as Session;
    const carolSession = (await ws.call("GET", "/workspace-api/session", undefined, carol)).body as Session;
    const aliceSession = (await ws.call("GET", "/workspace-api/session", undefined, alice)).body as Session;
    const daveSession = (await ws.call("GET", "/workspace-api/session", undefined, dave)).body as Session;

    const bobId = bobSession.principal!.user.id;
    const carolId = carolSession.principal!.user.id;
    const carolName = carolSession.principal!.user.name;
    const aliceId = aliceSession.principal!.user.id;
    const daveId = daveSession.principal!.user.id;

    // BP93: Enable `decisions.governance` (default OFF) before exercising BP74 decision rights & BP90 stances.
    await okHttp("admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true }, bob);

    // 1. BP74: Configure unified decision-rights rule dynamically resolving Carol (decider) & Alice (consulted)
    //    for `customer-discount` decisions with amount >= 10,000 USD.
    await okHttp(
      AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.upsert,
      {
        decisionTypeId: "customer-discount",
        name: "Enterprise discount >= $10k",
        priority: 10,
        condition: { minAmount: 10_000, currency: "USD" },
        deciders: [{ kind: "user", id: carolId }],
        consulted: [{ kind: "user", id: aliceId }],
        informed: [{ kind: "user", id: daveId }],
        agentDecision: "with_review",
      },
      bob,
    );

    // 2. Create decision WITHOUT statically listing Carol or Alice (only Bob is owner, state = "ready").
    const decision = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decisionCreate,
      {
        question: "Approve 15% multi-year enterprise discount for Acme Corp?",
        typeId: "customer-discount",
        state: "ready",
        fields: { amount: 25_000, currency: "USD" },
      },
      bob,
    );

    const addedOption = await okHttp<{ option: DecisionOption }>(
      DECISION_CAPABILITIES.optionAdd,
      {
        decisionId: decision.id,
        title: "Option A: 15% discount with annual prepayment",
        summary: "3-year enterprise agreement paid annually upfront",
      },
      bob,
    );
    const option = addedOption.option;

    // Create a shared Chat space with Bob, Alice, Carol, and Dave so everyone can read the proposal message anchor.
    const space = await okHttp<{ id: string }>(
      "chat.conversation.create",
      { kind: "space", name: "Enterprise Deal Desk", people: [aliceId, carolId, daveId] },
      bob,
    );
    const msg = await okHttp<{ id: string }>(
      "chat.message.send",
      { conversation: space.id, text: "Proposing 15% discount with annual prepayment for Acme Corp." },
      bob,
    );

    const proposalAnchor = {
      resource: { workspace: "default", type: "chat.message", id: msg.id },
      anchor: {
        kind: "message" as const,
        conversation: space.id,
        quote: { exact: "Proposing 15% discount with annual prepayment for Acme Corp." },
      },
    };

    // 3. BP90 propose -> resolves Carol as decider & Alice as consulted via LIVE BP74 DECISION_RIGHTS_PORT!
    const proposed = await okHttp<{
      proposal: { id: string; remindedConsultedIds?: string[] };
      deciderNotice: string;
    }>(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: option.id,
        optionVersion: 1,
        sourceKind: "chat_message",
        sourceId: `${space.id}:${msg.id}`,
        anchor: proposalAnchor,
      },
      bob,
    );

    assert.equal(
      proposed.deciderNotice,
      `Stances inform the decision; ${carolName} decides`,
      "Non-voting banner must name dynamically resolved BP74 decider Carol",
    );
    assert.deepEqual(
      proposed.proposal.remindedConsultedIds,
      [aliceId],
      "Only dynamically resolved consulted user Alice must be reminded",
    );

    // Repeat propose -> strictly idempotent (0 duplicate reminders).
    const reproposed = await okHttp<{ proposal: { id: string; remindedConsultedIds?: string[] } }>(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: option.id,
        optionVersion: 1,
        sourceKind: "chat_message",
        sourceId: `${space.id}:${msg.id}`,
        anchor: proposalAnchor,
      },
      bob,
    );
    assert.equal(reproposed.proposal.id, proposed.proposal.id);
    assert.deepEqual(reproposed.proposal.remindedConsultedIds, []);

    const stanceRemindersFor = async (hdrs: Headers) => {
      const att = await okHttp<{ items: Array<{ kind: string; level: string }> }>(
        "notifications.attention.list",
        { status: "all", limit: 100 },
        hdrs,
      );
      return att.items.filter((item) => item.kind === "decisions.stance.requested");
    };

    const aliceReminders = await stanceRemindersFor(alice);
    assert.equal(aliceReminders.length, 1, "Dynamically resolved consulted user Alice must receive strictly 1 Part K reminder");
    assert.equal(aliceReminders[0]!.level, "P2");
    assert.equal((await stanceRemindersFor(bob)).length, 0, "Owner Bob (not consulted) must receive 0 reminders");
    assert.equal((await stanceRemindersFor(carol)).length, 0, "Dynamically resolved decider Carol (not consulted) must receive 0 reminders");
    assert.equal((await stanceRemindersFor(dave)).length, 0, "Dynamically resolved informed user Dave (not consulted) must receive 0 reminders");

    // 4. BP90 setStance by Alice AND Bob on the SAME proposalId -> mirrors LIVE into BP89 as 2 independent stances!
    await okHttp(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        proposalId: proposed.proposal.id,
        optionId: option.id,
        optionVersion: 1,
        stance: "agree_with_conditions",
        conditionText: "Full first year invoiced upfront",
      },
      alice,
    );
    await okHttp(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        proposalId: proposed.proposal.id,
        optionId: option.id,
        optionVersion: 1,
        stance: "agree",
      },
      bob,
    );

    const evidenceStances = await okHttp<{
      items: EvidenceItem[];
      groups: Array<{ rootOriginId: string; countsAsIndependent: boolean }>;
      summary: { independentCount: number; totalAppearances: number; statedCount: number };
    }>(
      DECISION_CAPABILITIES.evidenceList,
      { decisionId: decision.id, kind: "position" },
      carol,
    );

    assert.equal(evidenceStances.items.length, 2, "Alice and Bob stances must both mirror live into BP89");
    assert.equal(evidenceStances.groups.length, 2, "Alice and Bob stances on the same proposal must NOT collapse into one group");
    assert.equal(evidenceStances.summary.independentCount, 2, "Alice and Bob must count as 2 independent stances");
    assert.equal(evidenceStances.summary.statedCount, 2);

    const aliceEv = evidenceStances.items.find((item) => item.authorId === aliceId);
    const bobEv = evidenceStances.items.find((item) => item.authorId === bobId);
    assert.ok(aliceEv, "Alice's mirrored stance must be present in BP89 evidence");
    assert.equal(aliceEv.stance, "agree_with_conditions");
    assert.deepEqual(aliceEv.conditions, ["Full first year invoiced upfront"]);
    assert.equal(aliceEv.assertion, "stated");
    assert.ok(bobEv, "Bob's mirrored stance must be present in BP89 evidence");
    assert.equal(bobEv.stance, "agree");
    assert.equal(bobEv.assertion, "stated");

    // Non-voting invariant: stances NEVER finalize the decision; Carol (BP74 decider) finalizes it explicitly!
    const beforeDecide = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionGet, { id: decision.id }, carol);
    assert.equal(beforeDecide.state, "ready", "Stances must leave decision in ready state until decider decides");

    const decided = await okHttp<DecisionRecord>(
      DECISION_CAPABILITIES.decide,
      {
        decisionId: decision.id,
        optionId: option.id,
        optionVersion: 1,
        rationale: "Approved with Alice's annual prepayment condition.",
      },
      carol,
    );
    assert.equal(decided.state, "decided", "Dynamically resolved BP74 decider Carol must be able to finalize the decision");

    // 5. BP77 recordStep & withdrawStep -> mirror LIVE into BP89 with bitemporal `knownAt` time travel!
    const signingValidAt = "2026-11-03T14:00:00.000Z";
    const withdrawalValidAt = "2026-11-10T16:30:00.000Z";

    const recorded = await okHttp<{ step: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult }>(
      DECISION_OUTCOME_CAPABILITIES.recordStep,
      {
        decisionId: decision.id,
        stepKey: "accepted_by_customer",
        gradedOutcome: "accepted",
        validFrom: signingValidAt,
        externalRecord: { label: "Quote #Q-2026-88", systemName: "Acme CRM", recordId: "Q-2026-88" },
        reason: "Customer signed quote acceptance",
      },
      carol,
    );
    assert.ok(recorded.step.evidenceId, "BP77 recordStep must link the live BP89 evidenceId");

    const evAfterRecord = await okHttp<{ items: EvidenceItem[] }>(
      DECISION_CAPABILITIES.evidenceList,
      { decisionId: decision.id, kind: "outcome_step" },
      carol,
    );
    const acceptedEv = evAfterRecord.items.find((item) => item.id === recorded.step.evidenceId);
    assert.ok(acceptedEv, "Recorded outcome step must appear live in BP89 decisions.evidence.list");
    assert.equal(acceptedEv.outcomeStepKey, "accepted_by_customer");
    assert.equal(acceptedEv.gradedOutcome, "accepted");
    assert.equal(acceptedEv.validFrom, signingValidAt);

    // Capture a bitemporal `knownAt` watermark strictly between recordStep and withdrawStep.
    await delay(15);
    const knownAtBeforeWithdrawal = new Date().toISOString();
    await delay(15);

    const withdrawn = await okHttp<{ withdrawal: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult }>(
      DECISION_OUTCOME_CAPABILITIES.withdrawStep,
      {
        decisionId: decision.id,
        stepKey: "accepted_by_customer",
        validFrom: withdrawalValidAt,
        reason: "Customer cancelled quote acceptance 7 days later",
      },
      carol,
    );
    assert.ok(withdrawn.withdrawal.evidenceId, "BP77 withdrawStep must link the live BP89 reversal evidenceId");
    assert.equal(
      withdrawn.ladder.steps.find((s) => s.stepKey === "accepted_by_customer")?.status,
      "withdrawn",
      "Live BP77 ladder must show accepted_by_customer as withdrawn",
    );

    // Live BP89 view sees BOTH the original acceptance evidence and the withdrawal reversal derived from it.
    const evLive = await okHttp<{ items: EvidenceItem[] }>(
      DECISION_CAPABILITIES.evidenceList,
      { decisionId: decision.id, kind: "outcome_step" },
      carol,
    );
    const withdrawalEv = evLive.items.find((item) => item.id === withdrawn.withdrawal.evidenceId);
    assert.ok(withdrawalEv, "Withdrawal reversal must mirror live into BP89 decisions.evidence.list");
    assert.equal(withdrawalEv.outcomeStepKey, "accepted_by_customer");
    assert.equal(withdrawalEv.gradedOutcome, "unknown");
    assert.equal(withdrawalEv.validFrom, withdrawalValidAt);
    assert.equal(withdrawalEv.validTo, undefined);
    assert.equal(withdrawalEv.metadata?.withdrawal, true);
    assert.ok(
      withdrawalEv.provenance.wasDerivedFrom.includes(recorded.step.evidenceId!),
      "Withdrawal evidence must trace back via PROV-O wasDerivedFrom to the original acceptance evidence",
    );

    // Historical `knownAt` time travel in BOTH BP89 and BP77 sees ONLY the prior acceptance (zero knowledge of withdrawal)!
    const evHistorical = await okHttp<{ items: EvidenceItem[] }>(
      DECISION_CAPABILITIES.evidenceList,
      { decisionId: decision.id, kind: "outcome_step", knownAt: knownAtBeforeWithdrawal },
      carol,
    );
    assert.equal(evHistorical.items.length, 1, "Bitemporal BP89 knownAt query must see only the pre-withdrawal outcome evidence");
    assert.equal(evHistorical.items[0]!.id, recorded.step.evidenceId);
    assert.equal(evHistorical.items[0]!.gradedOutcome, "accepted");

    const ladderHistorical = await okHttp<DecisionOutcomeLadderResult>(
      DECISION_OUTCOME_CAPABILITIES.list,
      { decisionId: decision.id, knownAt: knownAtBeforeWithdrawal },
      carol,
    );
    assert.equal(
      ladderHistorical.steps.find((s) => s.stepKey === "accepted_by_customer")?.status,
      "reached",
      "Bitemporal BP77 knownAt query must still report accepted_by_customer as reached",
    );
    assert.equal(ladderHistorical.withdrawals.length, 0);
  });
}
