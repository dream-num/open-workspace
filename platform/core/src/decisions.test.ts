import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { CAPABILITY_ID } from "./capability.ts";
import {
  AGENT_DECISION_MODES,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES,
  AUTHORIZATION_DECISION_RIGHTS_EVENTS,
  classifyRecommendationAdoption,
  DECISION_CAPABILITIES,
  DECISION_EVENTS,
  DECISION_REVERSIBILITIES,
  DECISION_SCOPES,
  DECISION_SOURCE_PATHS,
  DECISION_STATES,
  decisionBriefSchema,
  decisionOptionSchema,
  decisionPrecedentSchema,
  decisionRecommendationSchema,
  decisionRecordSchema,
  decisionReviewSchema,
  decisionRightsRuleSchema,
  decisionRightsSubjectSchema,
  decisionTypeSchema,
  EVIDENCE_ASSERTIONS,
  EVIDENCE_KINDS,
  evidenceExplanationSchema,
  evidenceItemSchema,
  evidenceProvenanceSchema,
  GRADED_OUTCOME_STATES,
  isAgentDecisionMode,
  isDecisionReversibility,
  isDecisionScope,
  isDecisionSourcePath,
  isDecisionState,
  isEvidenceAssertion,
  isEvidenceExplanation,
  isEvidenceItem,
  isEvidenceKind,
  isEvidenceProvenance,
  isGradedOutcomeState,
  isOptionVersion,
  isProvenanceActivity,
  isQuickStanceKind,
  isStanceKind,
  isWorkFailureClass,
  isWorkTimeClass,
  optionVersionSchema,
  outcomeStepDefinitionSchema,
  outcomeStepStateSchema,
  QUICK_STANCE_KINDS,
  STANCE_KINDS,
  WORK_FAILURE_CLASSES,
  WORK_TIME_CLASSES,
  type DecisionBrief,
  type DecisionOption,
  type DecisionPrecedent,
  type DecisionRecord,
  type DecisionReview,
  type DecisionRightsRule,
  type DecisionType,
  type EvidenceExplanation,
  type EvidenceItem,
  type OptionVersion,
  type OutcomeStepDefinition,
  type OutcomeStepState,
} from "./decisions.ts";
import { EVENT_TYPE } from "./event.ts";
import {
  externalRecordSchema as outsideExternalRecordSchema,
  type ExternalRecordReference as OutsideExternalRecordReference,
} from "./outside-connections.ts";
import { externalRecordSchema, type ExternalRecordReference } from "./resource.ts";

const ajv = new Ajv();

test("all DECISION_CAPABILITIES and DECISION_EVENTS satisfy CAPABILITY_ID and EVENT_TYPE while invalid IDs are rejected", () => {
  const capIds = Object.values(DECISION_CAPABILITIES);
  assert.equal(capIds.length, 51);
  assert.equal(new Set(capIds).size, capIds.length);
  for (const id of [...capIds, ...Object.values(AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES)]) {
    assert.match(id, CAPABILITY_ID, `capability id failed CAPABILITY_ID: ${id}`);
  }

  const eventTypes = Object.values(DECISION_EVENTS);
  assert.equal(eventTypes.length, 23);
  assert.equal(new Set(eventTypes).size, eventTypes.length);
  for (const type of [...eventTypes, ...Object.values(AUTHORIZATION_DECISION_RIGHTS_EVENTS)]) {
    assert.match(type, EVENT_TYPE, `event type failed EVENT_TYPE: ${type}`);
  }

  for (const invalidCap of [
    "Decisions.decide",
    "decisions.",
    "decisions..decide",
    "DECISIONS.x",
    "decisions.unknown",
    "decisions.rights.WhoDecides",
    "decisions.rights.who_decides",
  ]) {
    assert.equal(CAPABILITY_ID.test(invalidCap), false, `CAPABILITY_ID unexpectedly accepted ${invalidCap}`);
  }

  for (const invalidEvent of [
    "Decisions.decide",
    "decisions.",
    "decisions..decide",
    "DECISIONS.x",
    "decisions.policy.InForce",
    "decisions.decision.Opened",
  ]) {
    assert.equal(EVENT_TYPE.test(invalidEvent), false, `EVENT_TYPE unexpectedly accepted ${invalidEvent}`);
  }
});

test("classifyRecommendationAdoption distinguishes adopted, modified_then_adopted, and not_adopted (E.2)", () => {
  assert.equal(classifyRecommendationAdoption("opt-b", 1, "opt-b", 1), "adopted");
  assert.equal(classifyRecommendationAdoption("opt-b", 1, "opt-b", 2), "modified_then_adopted");
  assert.equal(classifyRecommendationAdoption("opt-b", 2, "opt-b", 1), "modified_then_adopted");
  // Same option without a proven matching version is classified as modified_then_adopted (never blindly adopted).
  assert.equal(classifyRecommendationAdoption("opt-b", 1, "opt-b", undefined), "modified_then_adopted");
  assert.equal(classifyRecommendationAdoption("opt-b", 1, "opt-b", null), "modified_then_adopted");
  assert.equal(classifyRecommendationAdoption("opt-b", 1, "opt-a", 1), "not_adopted");
  assert.equal(classifyRecommendationAdoption("opt-b", 1, "none", undefined), "not_adopted");
  assert.equal(classifyRecommendationAdoption("opt-b", 1, null, null), "not_adopted");
  assert.equal(classifyRecommendationAdoption("opt-b", 1, undefined, undefined), "not_adopted");
});

test("shared enums and runtime guards cover all Part Z, Z.17, and Part Y.2/Y.3 vocabularies", () => {
  assert.deepEqual(DECISION_STATES, ["open", "preparing", "ready", "decided", "carrying_out", "done", "reviewed", "withdrawn"]);
  assert.deepEqual(DECISION_SOURCE_PATHS, ["structured", "model", "outside_agent", "manual"]);
  assert.deepEqual(DECISION_SCOPES, ["this_case_only", "until_date", "standing"]);
  assert.deepEqual(DECISION_REVERSIBILITIES, ["reversible", "costly_to_reverse", "irreversible"]);
  assert.deepEqual(AGENT_DECISION_MODES, ["not_allowed", "with_review", "without_review"]);
  assert.deepEqual(EVIDENCE_KINDS, ["proposal", "position", "condition", "correction", "withdrawal", "fact", "outcome_step"]);
  assert.deepEqual(STANCE_KINDS, ["agree", "disagree", "agree_with_conditions", "question", "abstain"]);
  assert.deepEqual(QUICK_STANCE_KINDS, ["agree", "disagree", "agree_with_conditions", "question"]);
  assert.deepEqual(EVIDENCE_ASSERTIONS, ["stated", "inferred", "confirmed", "rejected"]);
  assert.deepEqual(WORK_TIME_CLASSES, [
    "model_processing",
    "outside_call",
    "waiting_person",
    "waiting_approval",
    "waiting_outside_system",
    "queued",
  ]);
  assert.deepEqual(WORK_FAILURE_CLASSES, [
    "model_output_invalid",
    "outside_error",
    "refused_by_policy",
    "declined_by_person",
    "expired_waiting",
    "unknown",
  ]);
  assert.deepEqual(GRADED_OUTCOME_STATES, [
    "sent",
    "accepted",
    "stored",
    "completed_in_business_terms",
    "unknown",
  ]);

  assert.ok(DECISION_STATES.every(isDecisionState));
  assert.ok(DECISION_SOURCE_PATHS.every(isDecisionSourcePath));
  assert.ok(DECISION_SCOPES.every(isDecisionScope));
  assert.ok(DECISION_REVERSIBILITIES.every(isDecisionReversibility));
  assert.ok(AGENT_DECISION_MODES.every(isAgentDecisionMode));
  assert.ok(EVIDENCE_KINDS.every(isEvidenceKind));
  assert.ok(STANCE_KINDS.every(isStanceKind));
  assert.ok(QUICK_STANCE_KINDS.every(isQuickStanceKind));
  assert.equal(isQuickStanceKind("abstain"), false);
  assert.ok(EVIDENCE_ASSERTIONS.every(isEvidenceAssertion));
  assert.ok(WORK_TIME_CLASSES.every(isWorkTimeClass));
  assert.ok(WORK_FAILURE_CLASSES.every(isWorkFailureClass));
  assert.ok(GRADED_OUTCOME_STATES.every(isGradedOutcomeState));
});

test("OptionVersion, EvidenceProvenance, EvidenceItem, EvidenceExplanation, and OutcomeStep schemas & strict guards", () => {
  const validVersion = ajv.compile(optionVersionSchema);
  const validOption = ajv.compile(decisionOptionSchema);
  const validRec = ajv.compile(decisionRecommendationSchema);
  const validProv = ajv.compile(evidenceProvenanceSchema);
  const validEvidence = ajv.compile(evidenceItemSchema);
  const validExplanation = ajv.compile(evidenceExplanationSchema);
  const validStepDef = ajv.compile(outcomeStepDefinitionSchema);
  const validStepState = ajv.compile(outcomeStepStateSchema);

  const optionV1: OptionVersion = {
    id: "ov-1",
    optionId: "opt-b",
    version: 1,
    summary: "Grant 18% renewal discount conditioned on 24-month commitment.",
    risks: ["Lower Q1 gross margin"],
    cost: "$14,400 annualized",
    needs: ["Finance director approval"],
    closesAt: "2026-12-18T17:00:00Z",
    proposedByEvidenceId: "ev-1",
    createdAt: "2026-12-08T09:00:00Z",
  };
  assert.equal(validVersion(optionV1), true);
  assert.equal(isOptionVersion(optionV1), true);
  assert.equal(validVersion({ ...optionV1, version: 0 }), false);
  assert.equal(isOptionVersion({ ...optionV1, version: 0 }), false);
  assert.equal(isOptionVersion({ ...optionV1, extraField: "no" }), false);

  const option: DecisionOption = {
    id: "opt-b",
    decisionId: "dec-1",
    title: "Option B — 18% multi-year discount",
    currentVersion: 1,
    versions: [optionV1],
  };
  assert.equal(validOption(option), true);

  assert.equal(
    validRec({
      id: "rec-1",
      optionId: "opt-b",
      optionVersion: 1,
      by: "agent-secretary",
      byKind: "agent",
      onBehalfOf: "user-alice",
      confidence: 0.84,
      whatWouldChangeIt: "If customer declines the 24-month lock-in.",
      adoptionLabel: classifyRecommendationAdoption("opt-b", 1, "opt-b", 2),
      createdAt: "2026-12-08T09:05:00Z",
    }),
    true,
  );

  const evidence: EvidenceItem = {
    id: "ev-2",
    workspaceId: "acme",
    decisionId: "dec-1",
    kind: "position",
    stance: "agree_with_conditions",
    optionId: "opt-b",
    optionVersion: 1,
    anchor: {
      resource: { workspace: "acme", type: "chat.message", id: "msg-88" },
      anchor: {
        kind: "message",
        conversation: "conv-sales",
        thread: "msg-80",
        quote: { exact: "Agree if 24-month term is signed", prefix: "Finance: " },
      },
      revision: "msg-rev-1",
    },
    quote: { exact: "Agree if 24-month term is signed", prefix: "Finance: " },
    authorId: "user-bob",
    authorKind: "person",
    validFrom: "2026-12-08T09:10:00Z",
    recordedAt: "2026-12-08T09:10:02Z",
    assertion: "confirmed",
    confirmedBy: "user-bob",
    confirmedAt: "2026-12-08T09:10:02Z",
    conditions: ["Customer signs 24-month contract"],
    scope: "this_case_only",
    provenance: {
      wasAttributedTo: "user-bob",
      wasGeneratedBy: { kind: "person_act", actorId: "user-bob", sourcePlatform: "workspace.chat" },
      wasDerivedFrom: ["ev-1"],
      generatedAtTime: "2026-12-08T09:10:02Z",
      assertion: "confirmed",
      confidence: 1,
    },
    summary: "Finance agrees with Option B v1 subject to 24-month commitment.",
    basis: ["ev-1"],
    metadata: { channel: "sales-deals" },
  };
  assert.equal(validProv(evidence.provenance), true);
  assert.equal(isEvidenceProvenance(evidence.provenance), true);
  assert.equal(isProvenanceActivity(evidence.provenance.wasGeneratedBy), true);
  assert.equal(validEvidence(evidence), true);
  assert.equal(isEvidenceItem(evidence), true);

  // Strict runtime guard negative checks (NaN/Infinity, extra keys, bad optional fields, assertion mismatch).
  assert.equal(validEvidence({ ...evidence, optionVersion: 0 }), false);
  assert.equal(isEvidenceItem({ ...evidence, optionVersion: 0 }), false);
  assert.equal(isEvidenceItem({ ...evidence, extraProp: true }), false);
  assert.equal(isEvidenceItem({ ...evidence, confirmedBy: "" }), false);
  assert.equal(isEvidenceItem({ ...evidence, confirmedAt: "bad" }), false);
  assert.equal(isEvidenceItem({ ...evidence, rejectedBy: "" }), false);
  assert.equal(isEvidenceItem({ ...evidence, rejectedAt: "x" }), false);
  assert.equal(isEvidenceItem({ ...evidence, outcomeStepKey: "" }), false);
  assert.equal(isEvidenceItem({ ...evidence, summary: 123 }), false);
  assert.equal(isEvidenceItem({ ...evidence, metadata: "not-object" }), false);
  assert.equal(
    isEvidenceItem({ ...evidence, assertion: "stated", provenance: { ...evidence.provenance, assertion: "confirmed" } }),
    false,
  );
  assert.equal(validProv({ ...evidence.provenance, confidence: 1.5 }), false);
  assert.equal(isEvidenceProvenance({ ...evidence.provenance, confidence: 1.5 }), false);
  assert.equal(isEvidenceProvenance({ ...evidence.provenance, confidence: Number.NaN }), false);
  assert.equal(isEvidenceProvenance({ ...evidence.provenance, confidence: Number.POSITIVE_INFINITY }), false);
  assert.equal(isEvidenceProvenance({ ...evidence.provenance, extraKey: 1 }), false);
  assert.equal(isProvenanceActivity({ kind: "extraction_run", modelId: "" }), false);
  assert.equal(isProvenanceActivity({ kind: "extraction_run", unknownKey: "x" }), false);

  // EvidenceExplanation (`decisions.evidence.explain`) validation.
  const explanation: EvidenceExplanation = {
    item: evidence,
    rootOriginId: "ev-1",
    lineageChain: [evidence],
    restatements: [],
    independentCount: 1,
    basis: ["Direct statement in #sales-deals thread"],
  };
  assert.equal(validExplanation(explanation), true);
  assert.equal(isEvidenceExplanation(explanation), true);
  assert.equal(isEvidenceExplanation({ ...explanation, independentCount: -1 }), false);
  assert.equal(isEvidenceExplanation({ ...explanation, extraKey: true }), false);

  const stepDef: OutcomeStepDefinition = {
    key: "crm_confirmed",
    label: "Discount confirmed in CRM",
    order: 2,
    expectedGrade: "completed_in_business_terms",
    expectedLagDays: 3,
    sourceKind: "outside_record",
    required: true,
  };
  assert.equal(validStepDef(stepDef), true);

  const stepState: OutcomeStepState = {
    stepKey: "crm_confirmed",
    label: "Discount confirmed in CRM",
    status: "completed",
    gradedOutcome: "completed_in_business_terms",
    recordedAt: "2026-12-10T11:00:00Z",
    evidenceId: "ev-9",
    externalRecord: {
      label: "Acme Renewal #1001",
      recordId: "opp-1001",
      href: "https://crm.example/opportunities/opp-1001",
      connectionId: "conn-crm",
      systemName: "Acme CRM",
      lastSeenStatus: "Closed Won",
      lastSeenAt: "2026-12-10T11:00:00Z",
    },
  };
  assert.equal(validStepState(stepState), true);
});

test("DecisionRecord, DecisionType, DecisionRightsRule, DecisionReview, DecisionBrief, and DecisionPrecedent schemas validate full objects", () => {
  const crmRef: ExternalRecordReference = {
    label: "Opportunity #1001",
    recordId: "opp-1001",
    href: "https://crm.example/opp/1001",
    connectionId: "conn-crm",
    systemName: "Acme CRM",
    lastSeenStatus: "Negotiation",
    lastSeenAt: "2026-12-08T08:55:00Z",
  };
  const sameRef: OutsideExternalRecordReference = crmRef;
  const validateExternal = ajv.compile(externalRecordSchema);
  assert.equal(validateExternal(crmRef), true);
  assert.equal(ajv.compile(outsideExternalRecordSchema)(sameRef), true);
  assert.equal(validateExternal({ label: "Minimal legacy ref" }), true);
  assert.equal(validateExternal({ label: "Bad old field", lastStatus: "Open" }), false);

  const decision: DecisionRecord = {
    id: "dec-1",
    workspaceId: "acme",
    question: "Should we grant an 18% renewal discount to Northwind for a 24-month term?",
    typeId: "dtype-discount",
    state: "decided",
    source: {
      path: "structured",
      module: "approvals",
      sourceRef: { workspace: "acme", type: "approvals.request", id: "apr-10" },
    },
    ownerId: "user-alice",
    deciderIds: ["user-director"],
    consultedIds: ["user-bob"],
    informedIds: ["user-ops"],
    departmentId: "dept-sales",
    projectId: "proj-q1-renewals",
    reversibility: "costly_to_reverse",
    scope: "until_date",
    options: [
      {
        id: "opt-b",
        decisionId: "dec-1",
        title: "18% discount (24 months)",
        currentVersion: 1,
        versions: [
          {
            id: "ov-1",
            optionId: "opt-b",
            version: 1,
            summary: "18% off list with 24-month commitment.",
            createdAt: "2026-12-08T09:00:00Z",
          },
        ],
      },
    ],
    recommendations: [],
    materials: [
      {
        id: "mat-1",
        decisionId: "dec-1",
        kind: "outside_record",
        title: "Northwind Renewal Opportunity",
        externalRecord: crmRef,
        knownAt: "2026-12-08T08:55:00Z",
        sourcePath: "structured",
        addedBy: "user-alice",
        addedAt: "2026-12-08T09:00:00Z",
      },
    ],
    actions: [
      {
        id: "act-1",
        decisionId: "dec-1",
        kind: "outside_write",
        title: "Write approved discount back to CRM",
        externalRecord: crmRef,
        driver: "workspace",
        status: "done",
        gradedOutcome: "completed_in_business_terms",
        correlationId: "corr-1001",
        linkedBy: "user-alice",
        linkedAt: "2026-12-08T09:30:00Z",
        completedAt: "2026-12-08T09:31:00Z",
      },
    ],
    expectedOutcome: "Renewal closes before December 31.",
    outcomeSteps: [
      {
        stepKey: "crm_confirmed",
        status: "completed",
        gradedOutcome: "completed_in_business_terms",
        recordedAt: "2026-12-08T09:31:00Z",
      },
    ],
    choice: {
      optionId: "opt-b",
      optionVersion: 1,
      decidedBy: "user-director",
      decidedByKind: "agent",
      decidedAt: "2026-12-08T09:20:00Z",
      rationale: "Preserves strategic account with 24-month lock-in within discount exception policy.",
      rationaleDraftedByAi: true,
      conditions: ["24-month term"],
      scope: "until_date",
      agentDecision: {
        mode: "with_review",
        agentId: "agent-sales-assistant",
        delegationId: "del-12",
        effectiveRights: {
          matchedRuleIds: ["rule-1"],
          summary: "Delegated Sales Director authority with mandatory human review",
        },
        reviewerId: "user-director",
        reviewedAt: "2026-12-08T09:20:00Z",
        pendingChangeId: "pc-44",
        briefId: "brief-1",
      },
    },
    time: {
      deadlineAt: "2026-12-12T17:00:00Z",
      lastResponsibleMomentAt: "2026-12-11T17:00:00Z",
      freshnessMaxAgeDays: 14,
      effectiveFrom: "2026-12-08T09:20:00Z",
      effectiveUntil: "2026-12-31T23:59:59Z",
      supersedesDecisionId: "dec-0",
      expectedOutcomeLagDays: 30,
      reviewAt: "2027-01-07T09:00:00Z",
      stageDurationsMs: { model_processing: 1200, waiting_person: 600_000, outside_call: 450 },
    },
    policiesApplied: [
      {
        policyId: "pol-discount",
        fileId: "file-pol-1",
        title: "Sales Discount Policy",
        version: "2.0",
        effectiveFrom: "2026-01-01T00:00:00Z",
        pinnedAt: "2026-12-08T09:20:00Z",
      },
    ],
    exceptions: [
      {
        id: "exc-1",
        policyId: "pol-discount",
        policyVersion: "2.0",
        scope: "this_case_only",
        reason: "3% above standard 15% cap, approved by Sales Director.",
        grantedBy: "user-director",
        grantedAt: "2026-12-08T09:20:00Z",
      },
    ],
    assumptions: [
      {
        id: "asm-1",
        statement: "Beta milestone lands before May 15",
        watch: {
          kind: "smart_table_field",
          targetKey: "endDate",
          pinned: {
            resource: { workspace: "acme", type: "drive.file", id: "base-alpha" },
            anchor: { kind: "baseRecord", tableId: "tbl-milestones", recordId: "rec-beta" },
            revision: "rev-12",
          },
          expectedValue: "2026-05-15",
          operator: "lte",
        },
        status: "holding",
        createdAt: "2026-12-08T09:00:00Z",
      },
    ],
    dependsOnIds: [],
    contextCompleteness: {
      score: 0.85,
      workspaceItemsCount: 4,
      outsideReferencesCount: 1,
      bySourcePath: { structured: 3, manual: 1 },
      knownGaps: [
        { kind: "outside_meeting_no_minutes", description: "Initial negotiation call happened outside workspace." },
      ],
      partialOutsideWorkspace: true,
    },
    reopenCount: 0,
    fields: { discountPercent: 18, amount: 80_000, currency: "USD" },
    createdAt: "2026-12-08T09:00:00Z",
    updatedAt: "2026-12-08T09:31:00Z",
    version: 2,
  };
  assert.equal(ajv.compile(decisionRecordSchema)(decision), true);

  const dtype: DecisionType = {
    id: "dtype-discount",
    workspaceId: "acme",
    slug: "customer-discount",
    name: "Customer discount",
    description: "Approval and rationale for non-standard customer discounts.",
    rationaleRequired: true,
    defaultReversibility: "costly_to_reverse",
    reviewPeriodDays: 30,
    outcomeLagDays: 30,
    materialFreshnessDays: 14,
    agentDecision: "with_review",
    executionKind: "flow",
    executionRefId: "flow-crm-discount",
    starter: true,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    version: 1,
  };
  assert.equal(ajv.compile(decisionTypeSchema)(dtype), true);

  const rule: DecisionRightsRule = {
    id: "rule-1",
    workspaceId: "acme",
    decisionTypeId: "dtype-discount",
    priority: 10,
    condition: { departmentId: "dept-sales", field: "discountPercent", operator: "gte", value: 15 },
    deciders: [{ kind: "organization_role", id: "role-sales-director", label: "Sales Director" }],
    consulted: [{ kind: "organization_role", id: "role-finance-lead", label: "Finance Lead" }],
    informed: [{ kind: "group", id: "grp-revops", label: "RevOps" }],
    agentDecision: "with_review",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    version: 1,
  };
  assert.equal(ajv.compile(decisionRightsRuleSchema)(rule), true);

  const review: DecisionReview = {
    id: "rev-1",
    workspaceId: "acme",
    decisionId: "dec-1",
    outcome: "kept",
    expectedVsActual: "Renewal signed 6 days ahead of quarter close.",
    lessonsLearned: "24-month commitment offset the 3% margin exception.",
    gradedOutcome: "completed_in_business_terms",
    reviewedBy: "user-alice",
    reviewedAt: "2027-01-07T10:00:00Z",
  };
  assert.equal(ajv.compile(decisionReviewSchema)(review), true);

  const precedent: DecisionPrecedent = {
    decisionId: "dec-prev-9",
    question: "Grant 15% renewal discount to Contoso?",
    typeId: "dtype-discount",
    state: "reviewed",
    scope: "until_date",
    chosenOptionTitle: "15% multi-year discount",
    rationale: "Secured 24-month expansion.",
    decidedAt: "2026-09-14T15:00:00Z",
    reviewOutcome: "kept",
    gradedOutcome: "completed_in_business_terms",
    similarityScore: 0.91,
    knownAt: "2026-12-08T09:00:00Z",
  };
  assert.equal(ajv.compile(decisionPrecedentSchema)(precedent), true);

  const brief: DecisionBrief = {
    id: "brief-1",
    workspaceId: "acme",
    decisionId: "dec-1",
    question: decision.question,
    deadlineAt: decision.time.deadlineAt,
    optionsSummary: [
      { optionId: "opt-b", optionVersion: 1, title: "18% discount (24 months)", summary: "Multi-year lock-in." },
    ],
    precedents: [precedent],
    sources: [{ title: "Sales Discount Policy", knownAt: "2026-12-08T09:00:00Z", stale: false, inConflict: false }],
    policiesInForce: decision.policiesApplied,
    unknowns: ["Competitor quote validity unverified"],
    contextCompleteness: decision.contextCompleteness,
    aiGenerated: true,
    modelUse: "decisions.brief",
    generatedBy: "agent-secretary",
    audienceUserId: "user-director",
    generatedAt: "2026-12-08T09:05:00Z",
  };
  assert.equal(ajv.compile(decisionBriefSchema)(brief), true);
});

test("decisionRightsSubjectSchema allows omitted/empty id for manager_of_requester and department_head while requiring id for user/group/organization_role", () => {
  const validate = ajv.compile(decisionRightsSubjectSchema);
  assert.equal(validate({ kind: "manager_of_requester" }), true);
  assert.equal(validate({ kind: "manager_of_requester", id: "" }), true);
  assert.equal(validate({ kind: "department_head" }), true);
  assert.equal(validate({ kind: "department_head", id: "" }), true);
  assert.equal(validate({ kind: "department_head", id: "dept-sales" }), true);
  assert.equal(validate({ kind: "user", id: "user-ada" }), true);
  assert.equal(validate({ kind: "user", id: "" }), false);
  assert.equal(validate({ kind: "user" }), false);
  assert.equal(validate({ kind: "group", id: "" }), false);
  assert.equal(validate({ kind: "organization_role", id: "" }), false);
});
