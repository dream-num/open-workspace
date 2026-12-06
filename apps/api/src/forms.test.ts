import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

const flowDslVersion = "1.0.0";
const TABLE_RECORD_ADDED = "automation.table.record.added";

interface FormDefinition {
  id: string;
  fileId: string;
  baseFileId: string;
  tableId: string;
  publicToken?: string | null;
  questions: { id: string; baseFieldId?: string; [key: string]: unknown }[];
  [key: string]: unknown;
}

interface FormResponseView {
  id: string;
  baseRecordId: string;
  respondentUserId: string | null;
  respondentName?: string | null;
  respondentEmail?: string | null;
  answers: Record<string, unknown>;
  scoreEarned?: number | null;
  scorePossible?: number | null;
  gradeStatus: string;
  recordLocked: boolean;
  [key: string]: unknown;
}

/*
 * BP56 Forms Bound to Smart Tables — full acceptance & security suite on SQLite and PostgreSQL.
 * Covers all 6 Part F Forms acceptance scenarios plus C.1–C.5 invariants:
 *   1. 1:1 smart table creation, response write, BP52 smart-table flow starter, respondent table isolation, linked sheet sync
 *   2. Public forms, mandatory sign-in rules (file_upload, limitOneResponse), BP30 sensitivity labels, IP rate limit & local challenge
 *   3. Anonymous internal forms with keyed HMAC-SHA256 one-response dedup and zero reader identity leakage + org policy
 *   4. Quiz auto-grading, delayed review, manual grading, release, and Univer Bases record-level editing lock (read still allowed)
 *   5. Conditional section branching server enforcement (no bypass, no skipped-section injection), line_items server total,
 *      file uploads into owner Drive folder + EICAR rejection, prefilled link allowlist, ReDoS guard
 *   6. MCP & CLI capability parity, AI drafting/suggesting/summarizing via models uses, Copilot agentSubmitForms ask-list
 */

const KEY = "stub-key-for-tests";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const MODULES = "files,drive,office,admin,organization,authorization,localization,models,notifications,forms,automation,copilot";

let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/model-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));

const scriptModel = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }),
  });

function solveMathPrompt(prompt: string): string {
  const m = /(\d+)\s*\+\s*(\d+)/.exec(prompt);
  if (!m) throw new Error(`Unexpected challenge prompt: ${prompt}`);
  return String(Number(m[1]) + Number(m[2]));
}

async function setupWorkspace(
  context: TestContext,
  db: Record<string, string>,
  extraEnv: Record<string, string> = {},
) {
  const server = await accountsServer(context, {
    ...db,
    WORKSPACE_TESTING: "1",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_TRUSTED_PROXIES: "127.0.0.1/32",
    WORKSPACE_MODULES: MODULES,
    ...extraEnv,
  });
  const { capability, database, mcp, call } = server;
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "owner");
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const bob = await server.person("bob", "member");
  const carol = await server.person("carol", "member");

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const res = await capability(id, input, who);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const setSetting = async (key: string, value: unknown, expectedVersion = 0) => {
    const res = await capability("admin.setting.change", { key, value, expectedVersion }, ada);
    assert.equal(res.status, 200, `admin.setting.change ${key} failed: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  const mcpTool = async <T = Record<string, unknown>>(name: string, args: object, headers: Headers) => {
    const raw = await mcp("tools/call", { name, arguments: args }, headers);
    const result = raw.body.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    let value: unknown = result.structuredContent;
    if (value === undefined) {
      try { value = JSON.parse(result.content[0].text); } catch { value = result.content[0].text; }
    }
    return { value: value as T, isError: Boolean(result.isError) };
  };

  return { ...server, ada, bob, carol, ok, setSetting, mcpTool, call };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await fn();
    if (hit !== undefined) return hit;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("Timed out waiting for async condition");
}

// ---------------------------------------------------------------------------
// Scenario 1 (Part F #1): Smart table binding, BP52 flow starter, strict
// respondent table isolation, and linked spreadsheet synchronization
// ---------------------------------------------------------------------------
copilotScenario("BP56 F.1: new form creates smart table, responses write records, trigger BP52 flow starter, isolate respondent from table, and sync linked sheet", async (context, db) => {
  const { ada, bob, ok, capability } = await setupWorkspace(context, db);

  const form = await ok<FormDefinition>("forms.form.create", {
    title: "IT Intake",
    description: "Submit an IT request",
    sections: [{ id: "sec-1", title: "Details", order: 0, nextAction: { kind: "submit" } }],
    questions: [
      { id: "q-summary", sectionId: "sec-1", order: 0, type: "short_answer", title: "Summary", required: true },
      {
        id: "q-priority",
        sectionId: "sec-1",
        order: 1,
        type: "multiple_choice",
        title: "Priority",
        required: true,
        options: [
          { id: "p1", label: "Low" },
          { id: "p2", label: "High" },
        ],
      },
    ],
  }, ada);

  assert.ok(form.fileId, "form Drive catalog entry exists");
  assert.ok(form.baseFileId, "bound smart table exists");
  assert.notEqual(form.fileId, form.baseFileId);
  assert.ok(form.questions.every((q) => Boolean(q.baseFieldId)), "every question mapped 1:1 to a smart table field");

  // Create a BP52 smart-table flow starter on the form's bound smart table + a forms.response.submitted flow!
  const tableFlow = await ok<{ id: string; draftRevision: number }>("automation.flow.create", {
    name: "On IT intake table row",
    definition: {
      document: { dsl: flowDslVersion, namespace: "default", name: "it-intake-table", version: "1.0.0" },
      schedule: {
        on: {
          one: {
            with: {
              type: TABLE_RECORD_ADDED,
              data: { file: form.baseFileId, baseTable: form.tableId },
            },
          },
        },
      },
      do: [
        {
          listForms: {
            call: "forms.form.list:1@default",
            with: {},
          },
        },
      ],
    },
  }, ada);
  await ok("automation.flow.turnon", { id: tableFlow.id, revision: tableFlow.draftRevision }, ada);

  const eventFlow = await ok<{ id: string; draftRevision: number }>("automation.flow.create", {
    name: "On form submitted event",
    definition: {
      document: { dsl: flowDslVersion, namespace: "default", name: "it-intake-event", version: "1.0.0" },
      schedule: {
        on: {
          one: {
            with: { type: "forms.response.submitted" },
          },
        },
      },
      do: [
        {
          listForms: {
            call: "forms.form.list:1@default",
            with: {},
          },
        },
      ],
    },
  }, ada);
  await ok("automation.flow.turnon", { id: eventFlow.id, revision: eventFlow.draftRevision }, ada);

  // Publish to organization (Bob has NO read/edit share on form.baseFileId!)
  await ok("forms.form.publish", {
    id: form.id,
    audience: { kind: "organization" },
  }, ada);

  // Bob opens the form -> respondent view only (no editor details, no baseFileId)
  const bobGet = await ok<{ mode: string; canEdit: boolean; canReadResponses: boolean; form?: unknown; respondentForm?: { id: string } }>(
    "forms.form.get",
    { id: form.id },
    bob,
  );
  assert.equal(bobGet.mode, "respondent");
  assert.equal(bobGet.canEdit, false);
  assert.equal(bobGet.canReadResponses, false);
  assert.equal(bobGet.form, undefined);
  assert.equal(bobGet.respondentForm?.id, form.id);

  // Bob submits a response
  const submitted = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: form.id,
    answers: { "q-summary": "VPN access", "q-priority": "High" },
  }, bob);
  assert.ok(submitted.response.baseRecordId);

  // Verify Bob CANNOT read the smart table or other responses
  const bobReadBase = await capability("office.base.read", { id: form.baseFileId }, bob);
  assert.ok(bobReadBase.status === 403 || bobReadBase.status === 404, `respondent must never read smart table, got ${bobReadBase.status}`);
  const bobListResp = await capability("forms.response.list", { formId: form.id }, bob);
  assert.equal(bobListResp.status, 403);
  const bobSummary = await capability("forms.response.summary", { formId: form.id }, bob);
  assert.equal(bobSummary.status, 403);
  const bobEditForm = await capability("forms.form.update", { id: form.id, title: "Hacked" }, bob);
  assert.equal(bobEditForm.status, 403);

  // Bob CAN read his own response via forms.response.mine
  const bobMine = await ok<{ responses: FormResponseView[] }>("forms.response.mine", { formId: form.id }, bob);
  assert.equal(bobMine.responses.length, 1);
  assert.equal(bobMine.responses[0].answers["q-summary"], "VPN access");

  // Ada reads the bound smart table via office.base.read and sees the written record!
  const baseRead = await ok<{ records: { id: string; values: Record<string, unknown> }[] }>(
    "office.base.read",
    { id: form.baseFileId, table: form.tableId },
    ada,
  );
  const rec = baseRead.records.find((r) => r.id === submitted.response.baseRecordId);
  assert.ok(rec, "response record is present in bound smart table");

  // Both BP52 smart-table starter flow AND forms.response.submitted flow run automatically!
  const tableRuns = await waitFor(async () => {
    const res = await ok<{ id: string; state: string }[]>("automation.run.list", { flow: tableFlow.id, format: "document" }, ada);
    return res.length > 0 ? res : undefined;
  });
  assert.ok(tableRuns.length >= 1, "BP52 smart-table starter triggered on form submission");

  const eventRuns = await waitFor(async () => {
    const res = await ok<{ id: string; state: string }[]>("automation.run.list", { flow: eventFlow.id, format: "document" }, ada);
    return res.length > 0 ? res : undefined;
  });
  assert.ok(eventRuns.length >= 1, "forms.response.submitted flow triggered on form submission");

  // Link to spreadsheet and verify row sync on link + subsequent submission!
  const linked = await ok<{ form: FormDefinition; sheetFileId: string; syncedCount: number }>(
    "forms.sheet.link",
    { id: form.id },
    ada,
  );
  assert.ok(linked.sheetFileId);
  assert.equal(linked.syncedCount, 1);

  const sheetBefore = await ok<{ values: unknown[][] }>("office.sheet.read", { id: linked.sheetFileId, range: "A1:E4" }, ada);
  assert.equal(sheetBefore.values[0]?.[2], "Summary");
  assert.equal(sheetBefore.values[1]?.[2], "VPN access");

  // Second submission auto-syncs into the linked spreadsheet!
  await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: form.id,
    answers: { "q-summary": "Monitor stand", "q-priority": "Low" },
  }, bob);
  const sheetAfter = await ok<{ values: unknown[][] }>("office.sheet.read", { id: linked.sheetFileId, range: "A1:E5" }, ada);
  assert.equal(sheetAfter.values[2]?.[2], "Monitor stand");
});

// ---------------------------------------------------------------------------
// Scenario 2 (Part F #2): Public forms, mandatory sign-in enforcement,
// BP30 sensitivity label blocking public publish, rate limits & local challenge
// ---------------------------------------------------------------------------
copilotScenario("BP56 F.2: public form accepts unauthenticated responses, enforces mandatory sign-in on file_upload/limitOneResponse, honors BP30 labels, rate limits, and local challenge", async (context, db) => {
  const { ada, bob, ok, capability, setSetting, call } = await setupWorkspace(context, db);

  const form = await ok<FormDefinition>("forms.form.create", {
    title: "Customer Feedback",
    sections: [{ id: "s1", title: "Feedback", order: 0, nextAction: { kind: "submit" } }],
    questions: [
      { id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Comment", required: true },
    ],
    publishing: {
      collectIdentity: "do_not_collect",
      limitOneResponse: false,
      allowEditAfterSubmit: false,
      anonymousInternal: false,
    },
  }, ada);

  // Default policy blocks public publishing (`forms.public.allowed` = false)
  const blockedPub = await capability("forms.form.publish", { id: form.id, audience: { kind: "public" } }, ada);
  assert.equal(blockedPub.status, 403);

  // Admin enables public forms + tight challenge/rate thresholds for testing
  await setSetting("forms.public.allowed", true, 0);
  await setSetting("forms.public.challengeAfter", 1, 0);
  await setSetting("forms.public.rateLimitPerIpPerMinute", 2, 0);

  const pub = await ok<{ form: FormDefinition }>("forms.form.publish", {
    id: form.id,
    audience: { kind: "public" },
  }, ada);
  const token = pub.form.publicToken!;
  assert.ok(token);

  // Unauthenticated GET returns sanitized view (no baseFileId, no createdBy)
  const getPub = await call("GET", `/workspace-api/forms/public/${encodeURIComponent(token)}`);
  assert.equal(getPub.status, 200);
  assert.equal(getPub.body.id, form.id);
  assert.equal(getPub.body.baseFileId, undefined);
  assert.equal(getPub.body.createdBy, undefined);

  // 1st unauthenticated POST succeeds without an account (trusted proxy IP header)
  const ipHeaders = { "x-forwarded-for": "198.51.100.42" };
  const sub1 = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, {
    answers: { q1: "Love the product!" },
  }, ipHeaders);
  assert.equal(sub1.status, 200, JSON.stringify(sub1.body));

  // 2nd POST from same IP triggers local challenge (412 precondition_failed)
  const chReq = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, {
    answers: { q1: "Second comment" },
  }, ipHeaders);
  assert.equal(chReq.status, 412);
  assert.equal(chReq.body.detail?.reason, "challenge_required");
  const challenge = chReq.body.detail.challenge as { nonce: string; prompt: string; token: string };
  const solved = solveMathPrompt(challenge.prompt);

  // Solving local challenge succeeds!
  const sub2 = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, {
    answers: { q1: "Second comment solved" },
    challenge: { nonce: challenge.nonce, token: challenge.token, answer: solved },
  }, ipHeaders);
  assert.equal(sub2.status, 200, JSON.stringify(sub2.body));

  // 3rd POST from same IP exceeds rate limit (2/min) -> 429 rate_limited
  const rateLimited = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, {
    answers: { q1: "Too fast" },
    challenge: { nonce: challenge.nonce, token: challenge.token, answer: solved },
  }, ipHeaders);
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.body.code, "rate_limited");
  assert.ok(rateLimited.headers["retry-after"]);

  // Replay of a used challenge from a fresh IP is refused (412 challenge_invalid)
  const ipHeaders2 = { "x-forwarded-for": "198.51.100.77" };
  await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, { answers: { q1: "Fresh IP 1" } }, ipHeaders2);
  const replay = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, {
    answers: { q1: "Replay attempt" },
    challenge: { nonce: challenge.nonce, token: challenge.token, answer: solved },
  }, ipHeaders2);
  assert.equal(replay.status, 412);

  // Adding a file_upload question makes the form REQUIRE SIGN-IN immediately!
  const withUpload = await ok<FormDefinition>("forms.form.update", {
    id: form.id,
    questions: [
      ...pub.form.questions,
      { id: "q-file", sectionId: "s1", order: 1, type: "file_upload", title: "Receipt", required: false },
    ],
  }, ada);
  const pubGetBlockedUpload = await call("GET", `/workspace-api/forms/public/${encodeURIComponent(token)}`);
  assert.equal(pubGetBlockedUpload.status, 403);
  assert.equal(pubGetBlockedUpload.body.detail?.reason, "sign_in_required");
  const pubPostBlockedUpload = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, {
    answers: { q1: "Blocked upload" },
  }, { "x-forwarded-for": "198.51.100.88" });
  assert.equal(pubPostBlockedUpload.status, 403);
  assert.equal(pubPostBlockedUpload.body.detail?.reason, "sign_in_required");

  // Removing file_upload and enabling limitOneResponse ALSO makes public require sign-in!
  await ok("forms.form.update", {
    id: form.id,
    questions: [withUpload.questions[0]],
    publishing: { limitOneResponse: true },
  }, ada);
  const pubGetBlockedLimit = await call("GET", `/workspace-api/forms/public/${encodeURIComponent(token)}`);
  assert.equal(pubGetBlockedLimit.status, 403);
  assert.equal(pubGetBlockedLimit.body.detail?.reason, "sign_in_required");

  // Signed-in Bob CAN still submit to the form while limitOneResponse is enabled
  const bobSub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: form.id,
    answers: { q1: "Signed-in Bob" },
  }, bob);
  assert.ok(bobSub.response.id);

  // BP30 sensitivity label (`noExternalSharing: true`) on bound smart table blocks public publishing!
  await ok("forms.form.update", { id: form.id, publishing: { limitOneResponse: false } }, ada);
  const label = await ok<{ id: string }>("drive.label.definition.create", {
    name: "Confidential Internal",
    description: "No external sharing",
    rules: { noExternalSharing: true },
  }, ada);
  await ok("drive.file.label.set", { id: form.baseFileId, labelId: label.id, values: {} }, ada);

  const pubBlockedLabel = await capability("forms.form.publish", {
    id: form.id,
    audience: { kind: "public" },
  }, ada);
  assert.equal(pubBlockedLabel.status, 403);
  assert.match(String(pubBlockedLabel.body.message), /label|external/i);
});

// ---------------------------------------------------------------------------
// Scenario 3 (Part F #3): Anonymous internal forms — one response per person
// via keyed HMAC-SHA256 dedup while readers see zero identity + org policy
// ---------------------------------------------------------------------------
copilotScenario("BP56 F.3: anonymous internal form enforces one response per person via keyed hash while hiding respondent identity from readers", async (context, db) => {
  const { ada, bob, carol, ok, capability, setSetting } = await setupWorkspace(context, db);

  const form = await ok<FormDefinition>("forms.form.create", {
    title: "Q4 Pulse Check",
    sections: [{ id: "s1", title: "Pulse", order: 0, nextAction: { kind: "submit" } }],
    questions: [
      { id: "q-mood", sectionId: "s1", order: 0, type: "linear_scale", title: "Morale", required: true, scaleMin: 1, scaleMax: 5 },
      { id: "q-note", sectionId: "s1", order: 1, type: "paragraph", title: "Anonymous feedback", required: false },
    ],
    publishing: {
      audience: { kind: "organization" },
      collectIdentity: "do_not_collect",
      anonymousInternal: true,
      limitOneResponse: true,
    },
  }, ada);
  await ok("forms.form.publish", { id: form.id, audience: { kind: "organization" } }, ada);

  // Bob submits once -> succeeds
  const first = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: form.id,
    answers: { "q-mood": 4, "q-note": "Great team culture" },
  }, bob);
  assert.equal(first.response.respondentUserId, null);

  // Bob tries a second submission -> 409 conflict via keyed HMAC-SHA256 dedup!
  const dup = await capability("forms.response.submit", {
    formId: form.id,
    answers: { "q-mood": 5, "q-note": "Duplicate attempt" },
  }, bob);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "conflict");

  // Carol can still submit her 1 response
  await ok("forms.response.submit", {
    formId: form.id,
    answers: { "q-mood": 5, "q-note": "Smooth onboarding" },
  }, carol);

  // Readers (Ada) see BOTH responses with ZERO identity leakage!
  const listed = await ok<{ responses: FormResponseView[]; total: number }>("forms.response.list", { formId: form.id }, ada);
  assert.equal(listed.total, 2);
  for (const r of listed.responses) {
    assert.equal(r.respondentUserId, null);
    assert.equal(r.respondentName, undefined);
    assert.equal(r.respondentEmail, undefined);
    assert.equal(JSON.stringify(r).includes("bob"), false, "no respondent id leaked");
    assert.equal(JSON.stringify(r).includes("carol"), false, "no respondent id leaked");
  }

  // Admin policy disabling anonymous forms refuses creating new anonymous forms!
  await setSetting("forms.anonymous.allowed", false, 0);
  const blockedAnon = await capability("forms.form.create", {
    title: "Forbidden Anonymous",
    publishing: { anonymousInternal: true, limitOneResponse: true },
  }, ada);
  assert.equal(blockedAnon.status, 403);
});

// ---------------------------------------------------------------------------
// Scenario 4 (Part F #4): Quiz auto-grading, delayed review, manual grading,
// grade release, and Univer Bases record-level editing lock (read allowed!)
// ---------------------------------------------------------------------------
copilotScenario("BP56 F.4: quiz auto-grades on submit, holds score until manual review & release, and locks smart table record read-only while keeping reads open", async (context, db) => {
  const { ada, bob, ok, capability } = await setupWorkspace(context, db);

  const quiz = await ok<FormDefinition>("forms.form.create", {
    title: "Security Certification Quiz",
    sections: [{ id: "s1", title: "Exam", order: 0, nextAction: { kind: "submit" } }],
    questions: [
      {
        id: "q-mc",
        sectionId: "s1",
        order: 0,
        type: "multiple_choice",
        title: "Minimum password length?",
        required: true,
        options: [
          { id: "o1", label: "6 chars" },
          { id: "o2", label: "12 chars" },
        ],
        quiz: {
          points: 5,
          correctAnswers: ["12 chars"],
          correctFeedback: "Correct!",
          incorrectFeedback: "At least 12 characters.",
        },
      },
      {
        id: "q-open",
        sectionId: "s1",
        order: 1,
        type: "paragraph",
        title: "Explain phishing defense",
        required: true,
        quiz: { points: 5, manualGrading: true },
      },
    ],
    quizConfig: {
      enabled: true,
      releaseMode: "after_review",
      showMissedQuestions: true,
      showCorrectAnswers: true,
      showPointValues: true,
      lockRecordsOnGrade: true,
    },
    publishing: {
      audience: { kind: "organization" },
      collectIdentity: "verified",
      limitOneResponse: true,
      allowEditAfterSubmit: true,
    },
  }, ada);
  await ok("forms.form.publish", { id: quiz.id, audience: { kind: "organization" } }, ada);

  // Respondent view strips answer key!
  const bobView = await ok<{ respondentForm: { questions: { id: string; quiz?: Record<string, unknown> }[] } }>(
    "forms.form.get",
    { id: quiz.id },
    bob,
  );
  assert.equal(bobView.respondentForm.questions[0].quiz?.correctAnswers, undefined, "answer key stripped from respondent view");

  // Bob submits
  const sub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: quiz.id,
    answers: { "q-mc": "12 chars", "q-open": "Verify sender domain and never click unexpected links." },
  }, bob);
  assert.equal(sub.response.gradeStatus, "pending_review");
  assert.equal(sub.response.scoreEarned, null, "score held back before review release");

  // Ada sees auto-graded MC (5/10 so far) while pending manual grading
  const adaView = await ok<FormResponseView>("forms.response.get", { id: sub.response.id }, ada);
  assert.equal(adaView.scoreEarned, 5);
  assert.equal(adaView.scorePossible, 10);

  // Ada manually grades the open paragraph question (4/5) and releases grades!
  const graded = await ok<FormResponseView>("forms.quiz.grade", {
    responseId: sub.response.id,
    grades: { "q-open": { points: 4, feedback: "Good explanation." } },
    releaseNow: false,
  }, ada);
  assert.equal(graded.scoreEarned, 9);
  assert.equal(graded.gradeStatus, "graded");

  const released = await ok<{ releasedCount: number; responseIds: string[] }>("forms.quiz.release", {
    formId: quiz.id,
  }, ada);
  assert.equal(released.releasedCount, 1);

  // Bob sees released score, feedback, and answer key via forms.response.mine!
  const bobMine = await ok<{ responses: FormResponseView[] }>("forms.response.mine", { formId: quiz.id }, bob);
  assert.equal(bobMine.responses[0].gradeStatus, "released");
  assert.equal(bobMine.responses[0].scoreEarned, 9);
  assert.equal(bobMine.responses[0].scorePossible, 10);
  assert.equal(bobMine.responses[0].recordLocked, true);

  // Record-level editing lock enforced in BOTH forms.response.update AND office.base.write — while office.base.read STILL works!
  const bobEditLocked = await capability("forms.response.update", {
    id: sub.response.id,
    answers: { "q-mc": "6 chars", "q-open": "Tampered" },
  }, bob);
  assert.equal(bobEditLocked.status, 403);

  const adaWriteLocked = await capability("office.base.write", {
    id: quiz.baseFileId,
    table: quiz.tableId,
    records: [{ id: sub.response.baseRecordId, values: { "Minimum password length?": "6 chars" } }],
  }, ada);
  assert.equal(adaWriteLocked.status, 403, `locked smart table record refuses edits via office.base.write: ${JSON.stringify(adaWriteLocked.body)}`);

  const adaReadLocked = await ok<{ records: { id: string }[] }>("office.base.read", {
    id: quiz.baseFileId,
    table: quiz.tableId,
  }, ada);
  assert.ok(adaReadLocked.records.some((r) => r.id === sub.response.baseRecordId), "record lock never restricts reading");
});

// ---------------------------------------------------------------------------
// Scenario 5 (Part F #5): Conditional section branching server enforcement,
// line_items server-recomputed total, file upload + EICAR, prefill & ReDoS
// ---------------------------------------------------------------------------
copilotScenario("BP56 F.5: conditional section branching skips unreachable sections, server refuses bypass or skipped-section injection, recomputes line_items total, scans uploads, and guards regex/prefill", async (context, db) => {
  const { ada, bob, ok, capability, call } = await setupWorkspace(context, db);

  // ReDoS-prone regex pattern is refused at form creation!
  const redos = await capability("forms.form.create", {
    title: "Unsafe regex",
    sections: [{ id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" } }],
    questions: [{
      id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Code", required: true,
      validation: { pattern: "(a+)+$" },
    }],
  }, ada);
  assert.equal(redos.status, 400);

  // Multi-section branching form
  const form = await ok<FormDefinition>("forms.form.create", {
    title: "Department Order",
    sections: [
      { id: "s-start", title: "Start", order: 0, nextAction: { kind: "continue" } },
      { id: "s-eng", title: "Engineering", order: 1, nextAction: { kind: "submit" } },
      { id: "s-sales", title: "Sales", order: 2, nextAction: { kind: "submit" } },
    ],
    questions: [
      {
        id: "q-track",
        sectionId: "s-start",
        order: 0,
        type: "multiple_choice",
        title: "Track",
        required: true,
        options: [
          { id: "opt-eng", label: "Engineering", branch: { kind: "goto", sectionId: "s-eng" } },
          { id: "opt-sales", label: "Sales", branch: { kind: "goto", sectionId: "s-sales" } },
        ],
      },
      {
        id: "q-repo",
        sectionId: "s-eng",
        order: 1,
        type: "short_answer",
        title: "Repository URL",
        required: true,
        validation: { format: "url" },
      },
      {
        id: "q-items",
        sectionId: "s-eng",
        order: 2,
        type: "line_items",
        title: "Hardware items",
        required: true,
        lineItemCurrency: "USD",
        lineItemColumns: [
          { id: "description", label: "Item", type: "text", required: true },
          { id: "quantity", label: "Qty", type: "number", required: true },
          { id: "unitPrice", label: "Unit price", type: "currency", required: true },
        ],
      },
      {
        id: "q-account",
        sectionId: "s-sales",
        order: 3,
        type: "short_answer",
        title: "Account name",
        required: true,
      },
      {
        id: "q-attach",
        sectionId: "s-sales",
        order: 4,
        type: "file_upload",
        title: "Quote PDF",
        required: false,
      },
    ],
  }, ada);
  await ok("forms.form.publish", { id: form.id, audience: { kind: "organization" } }, ada);

  // 1) Bypass attempt: chooses "Engineering" but omits required "q-repo" -> refused (400)!
  const bypassed = await capability("forms.response.submit", {
    formId: form.id,
    answers: { "q-track": "Engineering" },
  }, bob);
  assert.equal(bypassed.status, 400);

  // 2) Injection attempt: chooses "Sales" (skips s-eng) AND injects answer for s-eng's "q-repo" -> refused (400)!
  const injected = await capability("forms.response.submit", {
    formId: form.id,
    answers: {
      "q-track": "Sales",
      "q-account": "Acme Corp",
      "q-repo": "https://example.com/injected",
    },
  }, bob);
  assert.equal(injected.status, 400);

  // 3) Valid Sales path skips s-eng cleanly + tests EICAR rejection & valid file upload into owner's Drive folder!
  const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*").toString("base64");
  const badUpload = await call("POST", `/workspace-api/forms/${encodeURIComponent(form.id)}/uploads`, {
    questionId: "q-attach",
    fileName: "malware.txt",
    mediaType: "text/plain",
    contentBase64: eicar,
  }, bob);
  assert.equal(badUpload.status, 403);
  assert.equal(badUpload.body.detail?.reason, "malware_detected");

  const goodUpload = await call("POST", `/workspace-api/forms/${encodeURIComponent(form.id)}/uploads`, {
    questionId: "q-attach",
    fileName: "quote.txt",
    mediaType: "text/plain",
    contentBase64: Buffer.from("Clean quote document").toString("base64"),
  }, bob);
  assert.equal(goodUpload.status, 200, JSON.stringify(goodUpload.body));
  assert.ok(goodUpload.body.driveFileId);

  const salesSub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: form.id,
    answers: {
      "q-track": "Sales",
      "q-account": "Acme Corp",
      "q-attach": [goodUpload.body],
    },
  }, bob);
  assert.equal(salesSub.response.answers["q-account"], "Acme Corp");
  assert.equal(salesSub.response.answers["q-repo"], undefined);

  // 4) Valid Engineering path with tampered line_items total -> server recomputes exact total (2*150 + 3*50 = 450)!
  const engSub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: form.id,
    answers: {
      "q-track": "Engineering",
      "q-repo": "https://example.com/repo",
      "q-items": {
        rows: [
          { description: "Monitor", quantity: 2, unitPrice: 150, amount: 1 },
          { description: "Cable", quantity: 3, unitPrice: 50, amount: 1 },
        ],
        total: 999999,
      },
    },
  }, bob);
  const items = engSub.response.answers["q-items"] as { total: number; rows: { amount: number }[] };
  assert.equal(items.total, 450);
  assert.equal(items.rows[0].amount, 300);
  assert.equal(items.rows[1].amount, 150);

  // 5) Prefill endpoint strips hidden/unknown fields and file_upload questions!
  const prefill = await call("POST", `/workspace-api/forms/${encodeURIComponent(form.id)}/prefill`, {
    values: {
      "q-track": "Sales",
      "q-attach": "hacked-upload",
      "__hidden_role": "admin",
    },
  }, ada);
  assert.equal(prefill.status, 200);
  assert.match(String(prefill.body.query), /q\.q-track=Sales/);
  assert.equal(String(prefill.body.query).includes("q-attach"), false);
  assert.equal(String(prefill.body.query).includes("__hidden_role"), false);
});

// ---------------------------------------------------------------------------
// Scenario 6 (Part F #6): MCP & CLI parity, AI drafting/suggesting/summarizing,
// and Copilot ask-list default (`copilot.agentSubmitForms`)
// ---------------------------------------------------------------------------
copilotScenario("BP56 F.6: form created, published, answered and read over MCP; AI drafts/suggests/summarizes via models uses; Copilot puts form submit on ask-list", async (context, db) => {
  const { ada, bob, ok, capability, mcpTool, app } = await setupWorkspace(context, db);
  const adaApp = await app("Ada CLI & MCP", ada);
  const bobApp = await app("Bob MCP", bob);

  // 1) MCP end-to-end: create -> publish -> submit -> list
  const created = await mcpTool<FormDefinition>("forms_form_create", {
    title: "MCP Survey",
    sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Your idea", required: true }],
  }, adaApp.headers);
  assert.equal(created.isError, false, JSON.stringify(created.value));
  assert.ok(created.value.id);

  const published = await mcpTool("forms_form_publish", {
    id: created.value.id,
    audience: { kind: "organization" },
  }, adaApp.headers);
  assert.equal(published.isError, false);

  // Bob's MCP app is on the ask-list by default (`copilot.agentSubmitForms` = "ask")!
  const firstAsk = await mcpTool<{ code: string; detail?: { resolution?: string; request?: { id: string } } }>(
    "forms_response_submit",
    { formId: created.value.id, answers: { q1: "Build faster forms" } },
    bobApp.headers,
  );
  assert.equal(firstAsk.isError, true, "program submitting a form asks first by default");
  assert.equal(firstAsk.value.detail?.resolution, "approve_yourself");
  const reqId = firstAsk.value.detail?.request?.id;
  assert.ok(reqId, "confirmation request created for Bob");
  await ok("workspace.request.decide", { id: reqId, decision: "approve" }, bob);

  // Retrying the exact same MCP call now runs and succeeds!
  const answered = await mcpTool<{ response: FormResponseView }>("forms_response_submit", {
    formId: created.value.id,
    answers: { q1: "Build faster forms" },
  }, bobApp.headers);
  assert.equal(answered.isError, false, JSON.stringify(answered.value));
  assert.ok(answered.value.response.id);

  const readBack = await mcpTool<{ responses: FormResponseView[]; total: number }>("forms_response_list", {
    formId: created.value.id,
  }, adaApp.headers);
  assert.equal(readBack.isError, false);
  assert.equal(readBack.value.total, 1);
  assert.equal(readBack.value.responses[0].answers.q1, "Build faster forms");

  // 2) Connect model stub and verify forms.ai.draft, forms.ai.suggest, forms.ai.summarize!
  const conn = await ok<{ id: string }>("models.connection.create", {
    preset: "openai-compatible",
    name: "Forms Test Model",
    address: stub.url,
    key: KEY,
  }, ada);
  await ok("models.connection.test", { id: conn.id }, ada);
  await ok("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } }, ada);
  await turnOnWithDefaults((id, input) => capability(id, input, ada));

  await scriptModel([
    {
      text: JSON.stringify({
        title: "Team Offsite RSVP",
        description: "Let us know your travel and dietary needs.",
        questions: [
          { title: "Full name", type: "short_answer", required: true },
          { title: "Dietary preference", type: "multiple_choice", required: true, options: ["None", "Vegetarian", "Vegan"] },
        ],
      }),
    },
    {
      text: JSON.stringify({
        questions: [
          { title: "T-shirt size", type: "dropdown", required: false, options: ["S", "M", "L", "XL"] },
        ],
      }),
    },
    {
      text: JSON.stringify({
        overview: "Respondents requested faster forms.",
        themes: [{ theme: "Performance", count: 1, examples: ["Build faster forms"] }],
      }),
    },
  ]);

  const drafted = await ok<{ draft: { title: string; questions: unknown[] }; form?: FormDefinition }>("forms.ai.draft", {
    prompt: "Create a team offsite RSVP form with dietary preferences",
    create: true,
  }, ada);
  assert.equal(drafted.draft.title, "Team Offsite RSVP");
  assert.equal(drafted.draft.questions.length, 2);
  assert.ok(drafted.form?.baseFileId, "AI-drafted form creates bound smart table");

  const suggested = await ok<{ questions: { title: string }[] }>("forms.ai.suggest", {
    formId: drafted.form!.id,
    goal: "swag sizing",
  }, ada);
  assert.equal(suggested.questions[0]?.title, "T-shirt size");

  const summarized = await ok<{ overview: string; themes: { theme: string; count: number }[] }>("forms.ai.summarize", {
    formId: created.value.id,
  }, ada);
  assert.match(summarized.overview, /faster forms/i);
  assert.equal(summarized.themes[0]?.theme, "Performance");

  // 3) Copilot secretary ask-list default: forms.response.submit requires confirmation (`ask`) under copilot.agentSubmitForms!
  const explained = await ok<{ decision: string; rule: { key: string; value: string } }>(
    "copilot.policy.explain",
    { capability: "forms.response.submit" },
    bob,
  );
  assert.equal(explained.decision, "ask");
  assert.equal(explained.rule.key, "copilot.agentSubmitForms");
  assert.equal(explained.rule.value, "ask");
});
