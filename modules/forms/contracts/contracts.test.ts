import assert from "node:assert/strict";
import { test } from "node:test";
import { coverOf } from "./cover.ts";
import {
  assertSafeRegex,
  baseFieldTypeForQuestion,
  buildPrefillQuery,
  computeFormSummary,
  evaluateFormPath,
  evaluateSignInRequirement,
  formatAnswerForSheet,
  formTemplates,
  gradeQuizResponse,
  isSafeHttpUrl,
  localizeStarter,
  neutralizeSpreadsheetFormula,
  parsePrefillQuery,
  questionTypesForField,
  sanitizeResponseForRespondent,
  validateAllReachableAnswers,
  validateFormStructure,
  validateQuestionAnswer,
  type FormDefinition,
  type FormQuestion,
} from "./index.ts";

test("covers keep localized questions and visible choices, excluding quiz keys and remote URLs", () => {
  const starter = (id: string, locale: string) => {
    const template = localizeStarter(formTemplates.find(t => t.id === id)!, locale);
    return { ...template, title: template.name };
  };
  const event = starter("event-registration", "en-US");
  const cover = coverOf({ ...event, sections: [...event.sections].reverse(), questions: [...event.questions].reverse() });
  assert.deepEqual(cover.questions.map(q => q.title), ["Full name", "Email address"]);
  assert.equal(cover.headerArtwork, event.id);
  const cake = starter("cake-order", "zh-CN");
  const [question] = coverOf(cake).questions;
  assert.equal(question.title, "预计几人分享？");
  assert.deepEqual(question.options, ["2 至 4 人"]);
  const quiz = starter("knowledge-quiz", "en-US");
  const remote = coverOf({ ...quiz, theme: { ...quiz.theme, headerImageUrl: "https://example.org/photo" } });
  assert.deepEqual(Object.keys(remote).sort(), ["accentColor", "backgroundColor", "questions", "title"]);
  assert.ok(remote.questions.every(q => !("quiz" in q)));
  for (const headerImageData of ["data:text/html;base64,AA==", "data:image/png;base64," + "a".repeat(512 * 1024)]) {
    assert.ok(validateFormStructure({ ...event, theme: { ...event.theme, headerImageData } }).some(i => i.field === "theme.headerImageData"));
  }
  const custom = { ...event.theme, headerImageData: "data:image/png;base64,AAAA", headerPosition: { x: 0, y: 100 } };
  assert.deepEqual(coverOf({ ...event, theme: custom }).headerPosition, { x: 0, y: 100 });
  assert.equal(coverOf({ ...event, theme: { ...custom, headerImageData: null } }).headerPosition, undefined);
  for (const x of [-1, 4.5, 101]) {
    const theme = { ...custom, headerPosition: { x, y: 50 } };
    assert.ok(validateFormStructure({ ...event, theme }).some(i => i.field === "theme.headerPosition"));
  }
});

test("existing fields offer only question types that preserve the original column", () => {
  const types = ["text", "number", "currency", "rating", "date", "phone", "email", "singleSelect", "multiSelect"];
  for (const type of types) {
    const offered = questionTypesForField({ type, options: ["A", "B"] });
    assert.ok(offered.length, type);
    for (const question of offered) assert.equal(baseFieldTypeForQuestion(question), type);
  }
  for (const type of ["singleSelect", "multiSelect", "formula", "numbering", "recordId", "createdBy", "unknown"]) {
    assert.deepEqual(questionTypesForField({ type }), []);
  }
});

test("assertSafeRegex accepts safe patterns and refuses exponential and polynomial ReDoS constructs", () => {
  // Normal business/validation regexes (IDs, email, URL, phone, UUID) must continue passing.
  assert.ok(assertSafeRegex("^[A-Z]{2,4}-\\d{3,6}$").test("AB-1234"));
  assert.ok(assertSafeRegex("^(ORD|INV|PO)-\\d{4}-[A-Z]{2,4}$").test("ORD-2026-AB"));
  assert.ok(assertSafeRegex("^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$").test("ada@example.com"));
  assert.ok(assertSafeRegex("^https?://[a-zA-Z0-9.-]+/[a-zA-Z0-9._/-]*$").test("https://example.com/docs/v1"));
  assert.ok(assertSafeRegex("^\\+?[0-9\\-\\s]{7,15}$").test("+1 555-0100"));
  assert.ok(assertSafeRegex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").test("550e8400-e29b-41d4-a716-446655440000"));

  // Round 1 exponential & polynomial ReDoS vectors
  assert.throws(() => assertSafeRegex("(a+)+$"), /ReDoS|nested/i);
  assert.throws(() => assertSafeRegex("(a|aa)+$"), /ReDoS|nested|alternating/i);
  assert.throws(() => assertSafeRegex("([a-z]+)*"), /ReDoS|nested/i);
  assert.throws(() => assertSafeRegex("(\\w?\\w?)+!$"), /ReDoS|nested/i);
  assert.throws(() => assertSafeRegex("((a|aa))+$"), /ReDoS|nested|alternating/i);
  assert.throws(() => assertSafeRegex("\\w+\\w+\\w+\\w+\\w+!$"), /ReDoS|unbounded/i);
  assert.throws(() => assertSafeRegex("a+a+a+a+a+!$"), /ReDoS|unbounded/i);
  assert.throws(() => assertSafeRegex("a+b?a+"), /ReDoS|unbounded/i);
  assert.throws(() => assertSafeRegex(".*foo.*"), /ReDoS|unbounded/i);
  assert.throws(() => assertSafeRegex("^(?<x>a+)\\k<x>+$"), /backreference/i);
  assert.throws(() => assertSafeRegex("(foo)\\1"), /backreference/i);
  assert.throws(() => assertSafeRegex("(?<=foo)bar"), /lookahead|lookbehind/i);
  assert.throws(() => assertSafeRegex("a".repeat(201)), /exceeds/i);

  // Round 2 cross-group, bounded-range, and repeated-alternation ReDoS vectors
  assert.throws(() => assertSafeRegex("(\\w+)(\\w+)(\\w+)(\\w+)(\\w+)!$"), /ReDoS|unbounded|variable/i);
  assert.throws(() => assertSafeRegex("\\w{1,100}a\\w{1,100}a\\w{1,100}a\\w{1,100}a\\w{1,100}!$"), /ReDoS|variable/i);
  assert.throws(() => assertSafeRegex(`${"(a|aa)".repeat(25)}!$`), /ReDoS|alternat/i);
  assert.throws(() => assertSafeRegex("([a-z]{1,100})([a-z]{1,100})([a-z]{1,100})([a-z]{1,100})([a-z]{1,100})!$"), /ReDoS|variable/i);
  assert.throws(() => assertSafeRegex("(.*)(.*)(.*)(.*)!$"), /ReDoS|unbounded|variable/i);
  assert.throws(() => assertSafeRegex(`${"(?:\\w+a)".repeat(5)}!$`), /ReDoS|variable/i);

  // Round 3 unanchored & overlapping-delimiter polynomial ReDoS vectors
  assert.throws(() => assertSafeRegex("\\w+a\\w+a\\w+!$"), /ReDoS|unanchored|unbounded/i);
  assert.throws(() => assertSafeRegex("^ok|\\w+a\\w+a\\w+!$"), /ReDoS|unanchored|unbounded/i);
  assert.throws(() => assertSafeRegex("^\\w+a\\w+a\\w+!$"), /ReDoS|overlapping|unbounded/i);
  assert.throws(() => assertSafeRegex("^[a-z]+a[a-z]+a[a-z]+!$"), /ReDoS|overlapping|unbounded/i);
  assert.throws(() => assertSafeRegex("^(\\w+|x)a(\\w+|x)a(\\w+|x)!$"), /ReDoS|overlapping|unbounded/i);
});

test("validateFormStructure rejects javascript: and data: URLs in theme.headerImageUrl and layoutBlocks", () => {
  assert.equal(isSafeHttpUrl("https://example.com/banner.png"), true);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpUrl("data:text/html,<script>alert(1)</script>"), false);

  const badHeader = validateFormStructure({
    theme: { accentColor: "#673ab7", backgroundColor: "#f0ebf8", headerImageUrl: "javascript:alert(1)" },
    sections: [{ id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" } }],
    questions: [],
  });
  assert.ok(badHeader.some((i) => i.field === "theme.headerImageUrl"));

  const badBlock = validateFormStructure({
    sections: [{
      id: "s1",
      title: "S1",
      order: 0,
      nextAction: { kind: "submit" },
      layoutBlocks: [{ id: "b1", kind: "video", url: "javascript:alert(document.domain)" }],
    }],
    questions: [],
  });
  assert.ok(badBlock.some((i) => /http:\/\/ or https:\/\//i.test(i.message)));
});

test("allowOther answers are capped at 200 characters", () => {
  const mc: FormQuestion = {
    id: "q1", sectionId: "s1", order: 0, type: "multiple_choice", title: "Source", required: true,
    allowOther: true, options: [{ id: "o1", label: "Web" }],
  };
  assert.equal(validateQuestionAnswer(mc, "x".repeat(200)).issues.length, 0);
  assert.ok(validateQuestionAnswer(mc, "x".repeat(201)).issues.some((i) => /at most 200/i.test(i.message)));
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

  // Explicit empty prefillableQuestionIds: [] must disallow ALL questions (never fall back to allowing all)!
  const disallowAll = { ...form, publishing: { ...form.publishing, prefillableQuestionIds: [] } };
  assert.equal(buildPrefillQuery(disallowAll, { "q-name": "Ada" }), "");
  assert.deepEqual(parsePrefillQuery(disallowAll, "q.q-name=Ada").answers, {});

  // sanitizeResponseForRespondent strips manualGrades, hidden scorePossible, and public internal IDs.
  const sanitized = sanitizeResponseForRespondent(
    { quizConfig: { enabled: true, releaseMode: "immediately", showMissedQuestions: false, showCorrectAnswers: false, showPointValues: false } },
    {
      id: "r1", workspaceId: "ws1", formId: "f1", baseRecordId: "rec1", respondentUserId: null,
      answers: {}, scoreEarned: 5, scorePossible: 10, gradeStatus: "released",
      manualGrades: { q1: { points: 5, gradedBy: "secret-grader-id", feedback: "Good" } },
      questionGrades: [{ questionId: "q1", pointsEarned: 5, pointsPossible: 10, feedback: "Good" }],
      recordLocked: true, version: 1, createdAt: 1, updatedAt: 1,
    },
    { isPublic: true },
  );
  assert.equal("manualGrades" in sanitized, false);
  assert.equal("scorePossible" in sanitized, false);
  assert.equal("workspaceId" in sanitized, false);
  assert.equal("baseRecordId" in sanitized, false);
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
  assert.deepEqual(evaluateSignInRequirement({
    publishing: basePub,
    questions: [{ id: "q2", sectionId: "s1", order: 0, type: "person", title: "Owner", required: false }],
  }).reasons, ["directory_question"]);
  assert.deepEqual(evaluateSignInRequirement({
    publishing: basePub,
    questions: [{ id: "q3", sectionId: "s1", order: 0, type: "department", title: "Dept", required: false }],
  }).reasons, ["directory_question"]);
});

test("formatAnswerForSheet and neutralizeSpreadsheetFormula prevent OWASP formula injection while keeping typed numbers (S3-M1)", () => {
  const shortText: FormQuestion = { id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Note", required: false };
  const numeric: FormQuestion = { id: "q2", sectionId: "s1", order: 1, type: "number", title: "Delta", required: false };
  const checkboxes: FormQuestion = { id: "q3", sectionId: "s1", order: 2, type: "checkboxes", title: "Pick", required: false };

  for (const payload of [
    '=HYPERLINK("https://evil.example","Click")',
    "+cmd|' /C calc'!A0",
    "-1+1",
    "@SUM(1+1)",
    "  =1+1",
    "\t=1+1",
    "\r=1+1",
  ]) {
    assert.equal(neutralizeSpreadsheetFormula(payload), `'${payload}`);
    assert.equal(formatAnswerForSheet(shortText, payload), `'${payload}`);
  }
  assert.equal(formatAnswerForSheet(shortText, "Ordinary feedback"), "Ordinary feedback");
  assert.equal(formatAnswerForSheet(numeric, -42), -42);
  assert.equal(formatAnswerForSheet(checkboxes, ["=A1", "Safe"]), "'=A1, Safe");
  assert.equal(formatAnswerForSheet(shortText, null), null);
});

test("required checkboxes rejects whitespace-only string arrays", () => {
  const reqCheckboxes: FormQuestion = {
    id: "q-cb",
    sectionId: "s1",
    order: 0,
    type: "checkboxes",
    title: "Agreements",
    required: true,
    options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }],
  };
  const blankOnly = validateQuestionAnswer(reqCheckboxes, ["   ", "\t\n"]);
  assert.ok(blankOnly.issues.length > 0, "required checkboxes must reject whitespace-only arrays");
  assert.match(blankOnly.issues[0].message, /required/i);
});

test("Forms keeps text formatting separate from answer values and only accepts safe presentation data", () => {
  const sections = [{ id: "s", title: "Section", order: 0, nextAction: { kind: "submit" as const } }];
  const question: FormQuestion = {
    id: "q", sectionId: "s", title: "Name", type: "short_answer", order: 0, required: true,
    titleFormat: [{ runs: [{ end: 4, italic: true, link: "https://example.com" }] }],
    description: "First\nLast", descriptionFormat: [
      { list: "ol", runs: [{ end: 5, bold: true }] },
      { list: "ol", runs: [{ end: 4, underline: true }] },
    ],
    image: { url: "https://example.com/image.png" },
    attachments: [{ id: "guide", name: "Guide" }],
  };
  const validate = (patch: Partial<FormQuestion>) => validateFormStructure({ sections, questions: [{ ...question, ...patch }] });
  assert.deepEqual(validate({}), []);
  assert.ok(validate({ titleFormat: [{ runs: [{ end: 4, link: "javascript:alert(1)" }] }] }).length);
  assert.ok(validate({ titleFormat: [{ list: "ol", runs: [] }] }).length);
  assert.ok(validate({ titleFormat: [{ runs: [{ end: 3 }, { end: 2 }] }] }).length);
  assert.ok(validate({ image: { data: "data:image/svg+xml;base64,PHN2Zz4=" } }).length);
  assert.ok(validate({ attachments: [{ id: "", name: "" }] }).length);
  assert.ok(validate({ options: [{ id: "o", label: "One", image: { url: "file:///map" } }] }).length);
  assert.equal(validateQuestionAnswer(question, "Ann").value, "Ann");
});
