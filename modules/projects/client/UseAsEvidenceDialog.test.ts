import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecisionEvidenceMenuTarget } from "@open-workspace/client-core/decision-evidence-menu";
import { isPinnedAnchor } from "@open-workspace/core/anchors";
import { EVIDENCE_KINDS, STANCE_KINDS, type DecisionRecord } from "@open-workspace/core/project-records";
import {
  buildUseAsEvidencePayload,
  canContributeToDecision,
  defaultOptionChoiceForDecision,
  describeEvidenceTarget,
  filterPickerDecisions,
  parseConditionsInput,
  parseOptionChoice,
  pickDefaultDecision,
  sortPickerDecisions,
  UseAsEvidenceValidationError,
} from "./use-as-evidence-helpers.ts";

function sampleDecision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: "dec-1",
    workspaceId: "default",
    question: "Approve 12% Acme renewal discount?",
    state: "ready",
    source: { path: "manual" },
    ownerId: "u-owner",
    deciderIds: ["u-decider"],
    consultedIds: ["u-finance"],
    informedIds: [],
    reversibility: "reversible",
    scope: "this_case_only",
    options: [
      {
        id: "opt-a",
        decisionId: "dec-1",
        title: "12% with annual prepayment",
        currentVersion: 2,
        versions: [
          { id: "ov-1", optionId: "opt-a", version: 1, summary: "Initial 12% draft", createdAt: "2026-12-01T00:00:00Z" },
          { id: "ov-2", optionId: "opt-a", version: 2, summary: "12% with Q1 lock-in", createdAt: "2026-12-02T00:00:00Z" },
        ],
      },
    ],
    recommendations: [],
    materials: [],
    actions: [],
    outcomeSteps: [],
    time: {},
    policiesApplied: [],
    exceptions: [],
    assumptions: [],
    dependsOnIds: [],
    contextCompleteness: {
      score: 1,
      workspaceItemsCount: 1,
      outsideReferencesCount: 0,
      bySourcePath: { manual: 1 },
      knownGaps: [],
      partialOutsideWorkspace: false,
    },
    reopenCount: 0,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    version: 2,
    ...overrides,
  };
}

const chatTarget: DecisionEvidenceMenuTarget = {
  anchor: {
    resource: { workspace: "default", type: "chat.message", id: "msg-42" },
    anchor: {
      kind: "message",
      conversation: "conv-deal-desk",
      quote: { exact: "Finance signs off at 12% if paid annually in advance." },
    },
    revision: "1733700000000",
  },
  quote: { exact: "Finance signs off at 12% if paid annually in advance." },
  title: "Deal Desk",
  sourceApp: "chat",
};

test("buildUseAsEvidencePayload emits stated evidence with exact optionVersion, stance, scope, conditions, and zero model fields (DEC-AT-109)", () => {
  const payload = buildUseAsEvidencePayload(chatTarget, {
    decisionId: "dec-1",
    kind: "position",
    stance: "agree_with_conditions",
    optionChoice: "opt-a::2",
    scope: "this_case_only",
    conditionsText: "Full year paid in advance, Q1 signature\nFull year paid in advance",
    summary: "Finance conditional sign-off in Deal Desk",
  });

  assert.equal(payload.decisionId, "dec-1");
  assert.equal(payload.kind, "position");
  assert.equal(payload.stance, "agree_with_conditions");
  assert.equal(payload.optionId, "opt-a");
  assert.equal(payload.optionVersion, 2);
  assert.equal(payload.assertion, "stated");
  assert.equal(payload.scope, "this_case_only");
  assert.deepEqual(payload.conditions, ["Full year paid in advance", "Q1 signature"]);
  assert.equal(payload.summary, "Finance conditional sign-off in Deal Desk");
  assert.equal(payload.quote?.exact, "Finance signs off at 12% if paid annually in advance.");
  assert.equal(isPinnedAnchor(payload.anchor), true);
  assert.deepEqual(payload.metadata, {
    useAsEvidence: true,
    sourceApp: "chat",
    sourceTitle: "Deal Desk",
  });
  assert.equal("confidence" in payload, false);
  assert.equal("provenance" in payload, false);
});

test("buildUseAsEvidencePayload supports all 7 evidence kinds and omits stance for non-position kinds", () => {
  for (const kind of EVIDENCE_KINDS) {
    const payload = buildUseAsEvidencePayload(chatTarget, {
      decisionId: "dec-1",
      kind,
      stance: "disagree",
      optionChoice: "",
      scope: "",
    });
    assert.equal(payload.kind, kind);
    assert.equal(payload.assertion, "stated");
    assert.equal(payload.optionId, undefined);
    assert.equal(payload.optionVersion, undefined);
    assert.equal(payload.scope, undefined);
    if (kind === "position") {
      assert.equal(payload.stance, "disagree");
    } else {
      assert.equal(payload.stance, undefined);
    }
  }

  for (const stance of STANCE_KINDS) {
    const payload = buildUseAsEvidencePayload(chatTarget, {
      decisionId: "dec-1",
      kind: "position",
      stance,
    });
    assert.equal(payload.stance, stance);
  }
});

test("buildUseAsEvidencePayload handles baseRecord targets whose quote lives on target.quote rather than anchor.anchor", () => {
  const baseTarget: DecisionEvidenceMenuTarget = {
    anchor: {
      resource: { workspace: "default", type: "drive.file", id: "base-1" },
      anchor: { kind: "baseRecord", tableId: "tbl-1", recordId: "rec-9" },
      revision: "1733700000000",
    },
    quote: { exact: "Acme Corp · Margin: 68% · Risk: Low" },
    title: "Renewal Pipeline · Accounts",
    sourceApp: "office",
  };

  const payload = buildUseAsEvidencePayload(baseTarget, {
    decisionId: "dec-1",
    kind: "fact",
    optionChoice: "opt-a::1",
  });
  assert.equal(isPinnedAnchor(payload.anchor), true);
  assert.equal(payload.anchor.anchor.kind, "baseRecord");
  assert.equal(payload.quote?.exact, "Acme Corp · Margin: 68% · Risk: Low");
  assert.equal(payload.optionId, "opt-a");
  assert.equal(payload.optionVersion, 1);
  assert.equal(payload.assertion, "stated");
});

test("buildUseAsEvidencePayload rejects empty decisionId, invalid anchors, and position evidence without stance using localized error keys", () => {
  assert.throws(
    () => buildUseAsEvidencePayload(chatTarget, { decisionId: "  ", kind: "fact" }),
    (err: unknown) =>
      err instanceof UseAsEvidenceValidationError
      && err.messageKey === "projects.useAsEvidence.error.noDecision",
  );

  const badTarget: DecisionEvidenceMenuTarget = {
    anchor: {
      resource: { workspace: "default", type: "bad", id: "" },
      anchor: { kind: "message", conversation: "" },
    },
  };
  assert.throws(
    () => buildUseAsEvidencePayload(badTarget, { decisionId: "dec-1", kind: "fact" }),
    (err: unknown) =>
      err instanceof UseAsEvidenceValidationError
      && err.messageKey === "projects.useAsEvidence.error.invalidAnchor",
  );

  assert.throws(
    () => buildUseAsEvidencePayload(chatTarget, { decisionId: "dec-1", kind: "position", stance: "" }),
    (err: unknown) =>
      err instanceof UseAsEvidenceValidationError
      && err.messageKey === "projects.useAsEvidence.error.missingStance",
  );
});

test("sortPickerDecisions and pickDefaultDecision prefer editable decisions ahead of read-only informed decisions", () => {
  const informedOnly = sampleDecision({
    id: "dec-informed",
    ownerId: "u-other",
    deciderIds: ["u-other"],
    consultedIds: [],
    informedIds: ["u-me"],
  });
  const consulted = sampleDecision({
    id: "dec-consulted",
    ownerId: "u-other",
    deciderIds: ["u-other"],
    consultedIds: ["u-me"],
    informedIds: [],
  });
  const withdrawn = sampleDecision({
    id: "dec-withdrawn",
    state: "withdrawn",
    ownerId: "u-me",
  });

  assert.equal(canContributeToDecision(informedOnly, "u-me"), false);
  assert.equal(canContributeToDecision(consulted, "u-me"), true);

  const sorted = sortPickerDecisions([informedOnly, withdrawn, consulted], "u-me");
  assert.deepEqual(sorted.map((d) => d.id), ["dec-consulted", "dec-informed"]);
  assert.equal(pickDefaultDecision(sorted, undefined, "u-me")?.id, "dec-consulted");
  assert.equal(pickDefaultDecision(sorted, "dec-informed", "u-me")?.id, "dec-informed");
});

test("filterPickerDecisions excludes withdrawn decisions and matches by question, typeId, or option title", () => {
  const openDec = sampleDecision({ id: "dec-open", question: "Migrate billing provider?", typeId: "vendor-choice" });
  const withdrawnDec = sampleDecision({ id: "dec-withdrawn", question: "Withdrawn billing item", state: "withdrawn" });
  const readyDec = sampleDecision({
    id: "dec-ready",
    question: "Approve enterprise discount?",
    options: [
      {
        id: "opt-x",
        decisionId: "dec-ready",
        title: "Annual commitment tier",
        currentVersion: 1,
        versions: [{ id: "v1", optionId: "opt-x", version: 1, summary: "Annual", createdAt: "2026-12-01T00:00:00Z" }],
      },
    ],
  });

  const all = filterPickerDecisions([openDec, withdrawnDec, readyDec], "");
  assert.deepEqual(all.map((d) => d.id), ["dec-open", "dec-ready"]);

  assert.deepEqual(filterPickerDecisions([openDec, withdrawnDec, readyDec], "billing").map((d) => d.id), ["dec-open"]);
  assert.deepEqual(filterPickerDecisions([openDec, withdrawnDec, readyDec], "vendor-choice").map((d) => d.id), ["dec-open"]);
  assert.deepEqual(filterPickerDecisions([openDec, withdrawnDec, readyDec], "commitment").map((d) => d.id), ["dec-ready"]);
});

test("helper parsers handle option choices, conditions, and target preview extraction", () => {
  assert.deepEqual(parseOptionChoice("opt-1::3"), { optionId: "opt-1", optionVersion: 3 });
  assert.deepEqual(parseOptionChoice(""), {});
  assert.equal(defaultOptionChoiceForDecision(sampleDecision()), "opt-a::2");
  assert.equal(defaultOptionChoiceForDecision(sampleDecision({ options: [] })), "");

  assert.deepEqual(
    parseConditionsInput(" Prepayment , Q1 signoff \n Prepayment \r\n Legal review "),
    ["Prepayment", "Q1 signoff", "Legal review"],
  );

  const described = describeEvidenceTarget(chatTarget);
  assert.deepEqual(described, {
    anchorKind: "message",
    sourceLabel: "Deal Desk",
    quoteExact: "Finance signs off at 12% if paid annually in advance.",
  });
});
