import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canProduceLearningLabel,
  classifyHttpResponseGrade,
  compareN6LabelWeights,
  DEFAULT_CUSTOMER_DISCOUNT_LADDER,
  defaultOutcomeLadderForType,
  FAILURE_CLASSES,
  failureAttributionOwner,
  getN6LabelWeight,
  GRADED_OUTCOME_STATES,
  isAiOpsFailureClass,
  isConfirmedSuccessGrade,
  isExcludedFromLearningAndRates,
  isFailureClass,
  isHumanWaitingStageClass,
  isLlmOpsFailureClass,
  isOutcomeLadderStepStatus,
  isStageTimeClass,
  N6_LABEL_WEIGHT_TABLE,
  normalizeStageTimeClass,
  OUTCOME_LADDER_STEP_STATUSES,
  STAGE_TIME_CLASSES,
  toWorkTimeClass,
} from "./outcomes-stages.ts";

test("Y.2 stage time classes, failure classes, and clean attribution routing", () => {
  assert.deepEqual(STAGE_TIME_CLASSES, [
    "model_processing",
    "outside_call",
    "waiting_for_person",
    "waiting_for_approval",
    "waiting_for_outside_system",
    "queued",
  ]);
  assert.deepEqual(FAILURE_CLASSES, [
    "model_output_invalid",
    "outside_error",
    "refused_by_policy",
    "declined_by_person",
    "expired_waiting",
    "unknown",
  ]);
  assert.ok(STAGE_TIME_CLASSES.every(isStageTimeClass));
  assert.ok(FAILURE_CLASSES.every(isFailureClass));
  assert.equal(isStageTimeClass("waiting_person"), false);
  assert.equal(normalizeStageTimeClass("waiting_person"), "waiting_for_person");
  assert.equal(toWorkTimeClass("waiting_for_person"), "waiting_person");

  // Only model_output_invalid counts against LLMOps AI quality
  assert.equal(isLlmOpsFailureClass("model_output_invalid"), true);
  assert.equal(isLlmOpsFailureClass("outside_error"), false);
  assert.equal(isLlmOpsFailureClass("refused_by_policy"), false);
  assert.equal(isLlmOpsFailureClass("declined_by_person"), false);
  assert.equal(isLlmOpsFailureClass("expired_waiting"), false);
  assert.equal(isLlmOpsFailureClass("unknown"), false);

  // Only outside_error routes to AIOps
  assert.equal(isAiOpsFailureClass("outside_error"), true);
  assert.equal(isAiOpsFailureClass("model_output_invalid"), false);
  assert.equal(failureAttributionOwner("outside_error"), "aiops");
  assert.equal(failureAttributionOwner("model_output_invalid"), "llmops");
  assert.equal(failureAttributionOwner("declined_by_person"), "human");

  // Human waiting classes
  assert.equal(isHumanWaitingStageClass("waiting_for_person"), true);
  assert.equal(isHumanWaitingStageClass("waiting_for_approval"), true);
  assert.equal(isHumanWaitingStageClass("waiting_for_outside_system"), false);
});

test("Y.3 graded outcomes and strict unknown isolation", () => {
  assert.deepEqual(GRADED_OUTCOME_STATES, [
    "sent",
    "accepted",
    "stored",
    "completed_in_business_terms",
    "unknown",
  ]);
  assert.equal(classifyHttpResponseGrade(202, "http_2xx", false), "accepted");
  assert.equal(classifyHttpResponseGrade(200, "http_2xx", false), "stored");
  assert.equal(classifyHttpResponseGrade(200, "webhook_receipt", false), "accepted");
  assert.equal(classifyHttpResponseGrade(200, "webhook_receipt", true), "stored");
  assert.equal(classifyHttpResponseGrade(200, "erp_business_event", true), "completed_in_business_terms");
  assert.equal(classifyHttpResponseGrade(undefined, "http_2xx", false), "unknown");
  assert.equal(classifyHttpResponseGrade(503, "http_2xx", false), "unknown");

  assert.equal(isConfirmedSuccessGrade("stored"), true);
  assert.equal(isConfirmedSuccessGrade("completed_in_business_terms"), true);
  assert.equal(isConfirmedSuccessGrade("accepted"), false);
  assert.equal(isConfirmedSuccessGrade("unknown"), false);
  assert.equal(isExcludedFromLearningAndRates("unknown"), true);
  assert.equal(isExcludedFromLearningAndRates("completed_in_business_terms"), false);
});

test("Y.9 N.6 label weight table places completed_in_business_terms strictly above human confirmation", () => {
  const business = getN6LabelWeight("completed_in_business_terms");
  const pref = getN6LabelWeight("preference_pair");
  const detail = getN6LabelWeight("detail_confirm");
  const card = getN6LabelWeight("card_confirm");
  assert.equal(business.tier, "business_confirmed_highest");
  assert.ok(business.numericWeight > pref.numericWeight);
  assert.ok(business.numericWeight > detail.numericWeight);
  assert.ok(business.numericWeight > card.numericWeight);
  assert.ok(compareN6LabelWeights("completed_in_business_terms", "preference_pair") > 0);
  assert.ok(compareN6LabelWeights("completed_in_business_terms", "detail_confirm") > 0);
  assert.equal(N6_LABEL_WEIGHT_TABLE[0]?.signalKind, "completed_in_business_terms");
  assert.equal(canProduceLearningLabel("completed_in_business_terms"), true);
  assert.equal(canProduceLearningLabel("unknown"), false);
  assert.equal(canProduceLearningLabel("sent"), false);
});

test("Z.17 E.6 default customer discount ladder and status vocabulary", () => {
  assert.deepEqual(OUTCOME_LADDER_STEP_STATUSES, ["pending", "reached", "withdrawn", "unknown"]);
  assert.ok(OUTCOME_LADDER_STEP_STATUSES.every(isOutcomeLadderStepStatus));
  assert.deepEqual(
    DEFAULT_CUSTOMER_DISCOUNT_LADDER.map((s) => s.key),
    ["approved", "quote_sent", "accepted_by_customer", "contract_signed", "paid"],
  );
  assert.deepEqual(defaultOutcomeLadderForType("customer-discount"), DEFAULT_CUSTOMER_DISCOUNT_LADDER);
  assert.deepEqual(defaultOutcomeLadderForType(undefined), DEFAULT_CUSTOMER_DISCOUNT_LADDER);
});
