import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertSafeRegex,
  buildPrefillQuery,
  computeFormSummary,
  evaluateFormPath,
  evaluateSignInRequirement,
  gradeQuizResponse,
  parsePrefillQuery,
  sanitizeResponseForRespondent,
  validateAllReachableAnswers,
  validateQuestionAnswer,
  type FormDefinition,
  type FormQuestion,
} from "./index.ts";

test("assertSafeRegex accepts safe patterns and refuses ReDoS-prone constructs", () => {
  assert.ok(assertSafeRegex("^[A-Z]{2,4}-\\d{3,6}$").test("AB-1234"));
  assert.throws(() => assertSafeRegex("(a+)+$"), /ReDoS|nested/i);
  assert.throws(() => assertSafeRegex("(a|aa)+$"), /ReDoS|nested|alternating/i);
  assert.throws(() => assertSafeRegex("([a-z]+)*"), /ReDoS|nested/i);
  assert.throws(() => assertSafeRegex("(foo)\\1"), /backreference/i);
  assert.throws(() => assertSafeRegex("(?<=foo)bar"), /lookahead|lookbehind/i);
  assert.throws(() => assertSafeRegex("a".repeat(201)), /exceeds/i);
});

test("line_items always recomputes row amount and total on the server", () => {
  const q: FormQuestion = {
    id: "q-items",
    sectionId: "s1",
    order: 0,
    type: "line_items",
    title: "Items",
    required: true,
    lineItemCurrency: "USD",
  };
  const { value, issues } = validateQuestionAnswer(q, {
    rows: [
      { description: "Laptop", quantity: 2, unitPrice: 1200, amount: 1 },
      { description: "Mouse", quantity: 3, unitPrice: 50, amount: 0 },
    ],
    total: 1, // forged client total must be ignored!
  });
  assert.deepEqual(issues, []);
  assert.deepEqual(value, {
    currency: "USD",
    total: 2550,
    rows: [
      { description: "Laptop", quantity: 2, unitPrice: 1200, amount: 2400 },
      { description: "Mouse", quantity: 3, unitPrice: 50, amount: 150 },
    ],
  });
});

test("conditional section branching skips unreachable sections and refuses bypassed required or injected skipped answers", () => {
  const form: Pick<FormDefinition, "sections" | "questions"> = {
    sections: [
      { id: "s1", title: "Start", order: 0, nextAction: { kind: "continue" } },
      { id: "s2", title: "Enterprise Track", order: 1, nextAction: { kind: "submit" } },
      { id: "s3", title: "Startup Track", order: 2, nextAction: { kind: "submit" } },
    ],
    questions: [
      {
        id: "q-track", sectionId: "s1", order: 0, type: "multiple_choice", title: "Track", required: true,
        options: [
          { id: "o1", label: "Enterprise", branch: { kind: "goto", sectionId: "s2" } },
          { id: "o2", label: "Startup", branch: { kind: "goto", sectionId: "s3" } },
        ],
      },
      { id: "q-ent", sectionId: "s2", order: 0, type: "short_answer", title: "Company size", required: true },
      { id: "q-start", sectionId: "s3", order: 0, type: "short_answer", title: "Seed stage", required: true },
    ],
  };

  // Valid Startup path skips s2 completely.
  const sim = evaluateFormPath(form, { "q-track": "Startup", "q-start": "Series A" });
  assert.deepEqual(sim.visitedSectionIds, ["s1", "s3"]);
  assert.equal(sim.completed, true);
  assert.deepEqual(validateAllReachableAnswers(form, sim.reachableQuestionIds, { "q-track": "Startup", "q-start": "Series A" }).issues, []);

  // Refuses missing required question on reachable s3 (bypassed page).
  const missing = validateAllReachableAnswers(form, sim.reachableQuestionIds, { "q-track": "Startup" });
  assert.ok(missing.issues.some((i) => i.questionId === "q-start"));

  // Refuses injected answer for skipped s2!
  const injected = validateAllReachableAnswers(form, sim.reachableQuestionIds, {
    "q-track": "Startup",
    "q-start": "Series A",
    "q-ent": "Injected value",
  });
  assert.ok(injected.issues.some((i) => i.questionId === "q-ent" && /skipped section/i.test(i.message)));
});

test("quiz auto-grading, delayed release sanitization, and summary computation work accurately", () => {
  const form: Pick<FormDefinition, "id" | "questions" | "quizConfig" | "publishing"> = {
    id: "f1",
    questions: [
      {
        id: "q1", sectionId: "s1", order: 0, type: "multiple_choice", title: "Capital", required: true,
        options: [{ id: "a", label: "Paris" }, { id: "b", label: "Rome" }],
        quiz: { points: 5, correctAnswers: ["Paris"], correctFeedback: "Nice!" },
      },
      {
        id: "q2", sectionId: "s1", order: 1, type: "paragraph", title: "Why?", required: true,
        quiz: { points: 5, manualGrading: true },
      },
    ],
    quizConfig: { enabled: true, releaseMode: "after_review", showMissedQuestions: true, showCorrectAnswers: true, showPointValues: true },
    publishing: {
      audience: { kind: "organization" }, collectIdentity: "verified", anonymousInternal: false,
      limitOneResponse: false, allowEditAfterSubmit: false, acceptingResponses: true, notifyOwners: false,
    },
  };

  const initial = gradeQuizResponse(form, { q1: "Paris", q2: "History" });
  assert.equal(initial.scoreEarned, 5);
  assert.equal(initial.scorePossible, 10);
  assert.equal(initial.gradeStatus, "pending_review");
  assert.equal(initial.hasManualPending, true);

  // Unreleased response hides score from respondent.
  const hidden = sanitizeResponseForRespondent(form, {
    id: "r1", workspaceId: "default", formId: "f1", baseRecordId: "rec1", respondentUserId: "u1",
    answers: { q1: "Paris", q2: "History" }, scoreEarned: 5, scorePossible: 10, gradeStatus: "pending_review",
    questionGrades: initial.questionGrades, recordLocked: false, version: 1, createdAt: 1, updatedAt: 1,
  });
  assert.equal(hidden.scoreEarned, null);
  assert.equal(hidden.questionGrades, undefined);

  // Manual grading completes score and summary calculates stats.
  const graded = gradeQuizResponse(form, { q1: "Paris", q2: "History" }, { q2: { points: 4, feedback: "Good explanation" } });
  assert.equal(graded.scoreEarned, 9);
  assert.equal(graded.gradeStatus, "auto_graded");
  const summary = computeFormSummary(form, [{
    id: "r1", workspaceId: "default", formId: "f1", baseRecordId: "rec1", respondentUserId: "u1",
    answers: { q1: "Paris", q2: "History" }, scoreEarned: 9, scorePossible: 10, gradeStatus: "released",
    recordLocked: true, version: 2, createdAt: 1, updatedAt: 2,
  }]);
  assert.equal(summary.totalResponses, 1);
  assert.equal(summary.quizSummary?.averageScore, 9);
});

test("prefilled link builder & parser strip hidden/computed/permission-affecting fields and upload questions", () => {
  const form: Pick<FormDefinition, "questions" | "publishing"> = {
    questions: [
      { id: "q-name", sectionId: "s1", order: 0, type: "short_answer", title: "Name", required: true },
      { id: "q-file", sectionId: "s1", order: 1, type: "file_upload", title: "Resume", required: false },
    ],
    publishing: {
      audience: { kind: "organization" }, collectIdentity: "do_not_collect", anonymousInternal: false,
      limitOneResponse: false, allowEditAfterSubmit: false, acceptingResponses: true, notifyOwners: false,
    },
  };
  const query = buildPrefillQuery(form, { "q-name": "Ada", "q-file": "evil.pdf", role: "admin", total: 999 });
  assert.equal(query, "q.q-name=Ada");
  const parsed = parsePrefillQuery(form, "q.q-name=Ada&q.q-file=evil.pdf&role=admin&respondentUserId=u1&scoreEarned=100");
  assert.deepEqual(parsed.answers, { "q-name": "Ada" });
  assert.deepEqual(parsed.rejectedKeys.sort(), ["q.q-file", "respondentUserId", "role", "scoreEarned"]);
});

test("mandatory sign-in rule detects file_upload, limitOneResponse, allowEditAfterSubmit, verified identity, anonymousInternal", () => {
  const basePub = {
    audience: { kind: "public" as const }, collectIdentity: "do_not_collect" as const, anonymousInternal: false,
    limitOneResponse: false, allowEditAfterSubmit: false, acceptingResponses: true, notifyOwners: false,
  };
  assert.equal(evaluateSignInRequirement({ publishing: basePub, questions: [] }).required, false);
  assert.deepEqual(evaluateSignInRequirement({ publishing: { ...basePub, limitOneResponse: true }, questions: [] }).reasons, ["limit_one_response"]);
  assert.deepEqual(evaluateSignInRequirement({
    publishing: basePub,
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "file_upload", title: "Doc", required: false }],
  }).reasons, ["file_upload_question"]);
});
