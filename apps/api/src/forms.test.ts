import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { FORMS_RETENTION_SWEEP } from "@open-workspace/forms-server";
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { copilotScenario } from "./copilot-testing.ts";
import { installed } from "./modules.ts";
import { accountsServer, bearer, turnOnWithDefaults, type Headers } from "./testing.ts";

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
  let authorization: Authorization | undefined;
  let collaboration: Collaboration | undefined;
  let sweepFormsRetention: ((workspaceId: string, atMs?: number) => Promise<{ inspected: number; preserved: number; purged: number }>) | undefined;
  const wrappedModules = installed.map((mod) => {
    if (mod.manifest.id === "forms") {
      return {
        ...mod,
        async start(ctx: Parameters<typeof mod.start>[0], services: Parameters<typeof mod.start>[1]) {
          authorization = services.find(AUTHORIZATION);
          const wrappedServices: typeof services = {
            ...services,
            get: services.get.bind(services),
            find: services.find.bind(services),
            provide<T>(tok: Parameters<typeof services.provide<T>>[0], value: T) {
              if (tok === (FORMS_RETENTION_SWEEP as unknown)) {
                sweepFormsRetention = value as typeof sweepFormsRetention;
              }
              return services.provide(tok, value);
            },
          };
          return mod.start(ctx, wrappedServices);
        },
      };
    }
    if (mod.manifest.id === "office") {
      return {
        ...mod,
        start(ctx: Parameters<typeof mod.start>[0], services: Parameters<typeof mod.start>[1]) {
          collaboration = services.find(COLLABORATION);
          return mod.start(ctx, services);
        },
      };
    }
    return mod;
  });
  const server = await accountsServer(context, {
    ...db,
    WORKSPACE_TESTING: "1",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_TRUSTED_PROXIES: "127.0.0.1/32",
    WORKSPACE_MODULES: MODULES,
    ...extraEnv,
  }, wrappedModules);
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

  const setSetting = async (key: string, value: unknown, expectedVersion = 0, extra: Record<string, unknown> = {}) => {
    const res = await capability("admin.setting.change", { key, value, expectedVersion, ...extra }, ada);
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

  return { ...server, authorization: authorization!, collaboration, sweepFormsRetention, ada, bob, carol, ok, setSetting, mcpTool, call };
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

copilotScenario("BP56 F.6: HTTP and MCP share template IDs and preserve independent artwork changes", async (context, db) => {
  const { ada, ok, mcpTool, app } = await setupWorkspace(context, db);
  const client = await app("Template author", ada);
  type Gallery = { templates: { id: string; theme: { headerArtwork: string } }[] };
  type Draft = FormDefinition & { theme: { headerArtwork: string | null; accentColor: string } };
  const gallery = await ok<Gallery>("forms.templates.list", {}, ada);
  const listed = await mcpTool<Gallery>("forms_templates_list", {}, client.headers);
  assert.equal(listed.isError, false);
  assert.deepEqual(listed.value.templates.map((tpl) => tpl.id), gallery.templates.map((tpl) => tpl.id));
  const template = gallery.templates.find((tpl) => tpl.id === "wedding-rsvp");
  assert.ok(template);
  const draft = await mcpTool<Draft>("forms_form_create", { title: "Our wedding", templateId: template.id }, client.headers);
  assert.equal(draft.isError, false);
  assert.equal(draft.value.theme.headerArtwork, template.id);
  const { id, theme, questions } = draft.value;
  const changed = await ok<Draft>("forms.form.update", { id, theme: { headerArtwork: "flower-order" } }, ada);
  assert.equal(changed.theme.headerArtwork, "flower-order");
  assert.equal(changed.theme.accentColor, theme.accentColor);
  const cleared = await mcpTool<Draft>("forms_form_update", { id, theme: { headerArtwork: null } }, client.headers);
  assert.equal(cleared.isError, false);
  assert.equal(cleared.value.theme.headerArtwork, null);
  assert.deepEqual(cleared.value.questions, questions);
});

copilotScenario("BP56 F.1: picking existing fields preserves the source schema and isolates respondents", async (context, db) => {
  const { ada, bob, ok, capability, mcpTool, app } = await setupWorkspace(context, db);
  const { id } = await ok<{ id: string }>("office.document.create", { kind: "base", name: "Requests" }, ada);
  type Schema = { tableId: string; tables: { id: string; name: string }[]; fields: { id: string; name: string; options?: string[] }[] };
  const empty = await ok<Schema>("forms.form.fields", { baseFileId: id }, ada);
  const primary = empty.fields.find((f) => f.name === "Name")!;
  const initial = await ok<FormDefinition>("forms.form.create", {
    title: "Names", baseFileId: id, tableId: empty.tableId,
    questions: [{
      id: "name", sectionId: "sec-1", order: 0, title: "Your name", type: "short_answer",
      required: true, linkedField: true, baseFieldId: primary.id,
    }],
  }, ada);
  await ok("forms.form.publish", { id: initial.id, audience: { kind: "organization" } }, ada);
  await ok("forms.response.submit", { formId: initial.id, answers: { name: "Taylor" } }, bob);
  const names = await ok<{ records: { values: object }[] }>("office.base.read", { id }, ada);
  assert.deepEqual(names.records.at(-1)?.values, { Name: "Taylor" });
  await ok("office.base.reshape", { id, change: "add_table", name: "Intake" }, ada);
  await ok("office.base.reshape", {
    id, table: "Intake", change: "add_field", name: "Priority", type: "singleSelect", options: ["Normal", "Urgent", "urgent"],
  }, ada);
  const first = await ok<Schema>("forms.form.fields", { baseFileId: id }, ada);
  const source = { baseFileId: id, tableId: first.tables.find((table) => table.name === "Intake")!.id };
  const schema = await ok<Schema>("forms.form.fields", source, ada);
  assert.ok(!("records" in schema));
  const client = await app("Form author", ada);
  const read = await mcpTool<Schema>("forms_form_fields", source, client.headers);
  assert.equal(read.isError, false);
  assert.deepEqual(read.value.fields, schema.fields);
  const field = schema.fields.find((f) => f.name === "Priority")!;
  const question = {
    id: "priority", sectionId: "sec-1", order: 0, title: "How urgent is it?", type: "multiple_choice",
    required: true, linkedField: true, baseFieldId: field.id,
    options: field.options!.map((label, index) => ({ id: String(index), label })),
  };
  const input = { ...source, title: "Request form", questions: [question] };
  for (const questions of [
    [question, { ...question, id: "duplicate", order: 1 }],
    [{ ...question, type: "number", options: undefined }],
    [{ ...question, baseFieldId: "missing" }],
    [{ ...question, options: [{ id: "custom", label: "Other" }] }],
  ]) {
    const result = await capability("forms.form.create", { ...input, questions }, ada);
    assert.ok([400, 409].includes(result.status), JSON.stringify(result.body));
  }
  const form = await ok<FormDefinition>("forms.form.create", input, ada);
  assert.equal(form.tableId, source.tableId);
  assert.equal(form.questions[0].baseFieldId, field.id);
  await ok("forms.form.update", { id: form.id, questions: [{ ...question, title: "Choose priority" }] }, ada);
  await ok("forms.form.publish", { id: form.id, audience: { kind: "organization" } }, ada);
  assert.ok([403, 404].includes((await capability("forms.form.fields", source, bob)).status));
  const view = await ok<{ respondentForm: FormDefinition }>("forms.form.get", { id: form.id }, bob);
  assert.equal(view.respondentForm.questions[0].linkedField, undefined);
  assert.equal(view.respondentForm.questions[0].baseFieldId, undefined);
  const answer = { formId: form.id, answers: { priority: "urgent" } };
  await ok("forms.response.submit", answer, bob);
  const table = await ok<{ records: { values: object }[] }>("office.base.read", { id, table: source.tableId }, ada);
  assert.deepEqual(table.records.at(-1)?.values, { Priority: "urgent" });
  assert.deepEqual(await ok("forms.form.fields", source, ada), schema);
  const note = { id: "note", sectionId: "sec-1", order: 1, title: "Notes", type: "short_answer", required: false };
  const save = (questions: object[]) => ok<FormDefinition>("forms.form.update", { id: form.id, questions }, ada);
  const mixed = await save([question, note]);
  const again = await save([question, { ...note, title: "Details" }]);
  assert.equal(again.questions[1].baseFieldId, mixed.questions[1].baseFieldId);
  assert.equal((await ok<Schema>("forms.form.fields", source, ada)).fields.length, schema.fields.length + 1);
  // Even after the last selected question is removed, a matching title must not adopt the original column.
  const plain = { ...note, id: "plain", order: 0, title: "Priority" };
  const withoutLinked = await save([plain]);
  assert.notEqual(withoutLinked.questions[0].baseFieldId, field.id);
  const refreshed = await ok<Schema>("forms.form.fields", source, ada);
  assert.deepEqual(refreshed.fields.find((entry) => entry.id === field.id), field);
  const newField = refreshed.fields.find((entry) => entry.id === withoutLinked.questions[0].baseFieldId)!;
  await ok("forms.response.submit", { formId: form.id, answers: { plain: "No primary value" } }, bob);
  const written = await ok<{ records: { values: object }[] }>("office.base.read", { id, table: source.tableId }, ada);
  assert.deepEqual(written.records.at(-1)?.values, { [newField.name]: "No primary value" });
  await save([question]);
  await ok("office.base.reshape", { id, table: source.tableId, change: "delete_field", field: field.id }, ada);
  assert.equal((await capability("forms.response.submit", answer, bob)).status, 409);
  assert.equal((await capability("forms.form.update", { id: form.id, questions: [question] }, ada)).status, 409);
});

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
  const own = await ok<import("@open-workspace/core/access-review").AccessReviewByPersonResult>(
    "authorization.review.byPerson", { userId: "bob", resourceType: "forms.response" }, ada);
  const entry = own.entries.find(item => item.resource.id === submitted.response.id);
  assert.equal(entry?.actions?.read?.allowed, true);
  assert.equal(entry?.actions?.delete?.allowed, false);
  assert.ok(entry?.sources.some(source => source.via === "respondent"));
  assert.ok(!JSON.stringify(own).includes("VPN access"));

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

  const inspect = () => ok<{ publications: { id: string; action: string }[]; entries: { resource: { id: string } }[] }>(
    "authorization.review.byPerson", { userId: "bob" }, ada);
  const review = await inspect();
  assert.ok(review.publications.some(link => link.id === form.id && link.action === "respond"));
  assert.ok(!review.entries.some(entry => entry.resource.id === form.baseFileId));
  assert.ok(!JSON.stringify(review).includes(token));
  for (const format of ["csv", "json"]) {
    const exported = await ok<{ content: string }>("authorization.review.export", { mode: "by_person", userId: "bob", format }, ada);
    assert.ok(exported.content.includes(form.id));
    assert.ok(exported.content.includes("respond"));
    assert.ok(!exported.content.includes(token));
  }
  const byFile = await ok<{ publication?: { id: string } }[]>("authorization.review.resource", { type: "drive.file", id: form.fileId }, ada);
  assert.ok(byFile.some(row => row.publication?.id === form.id));
  assert.ok(!JSON.stringify(byFile).includes(token));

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

  await ok("forms.form.update", { id: form.id, publishing: { acceptingResponses: false } }, ada);
  assert.ok((await inspect()).publications.some(link => link.id === form.id && link.action === "view_closed_form"));
  await ok("forms.form.update", { id: form.id, publishing: { acceptingResponses: true } }, ada);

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
  assert.ok(!(await inspect()).publications.some(link => link.id === form.id));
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
  assert.ok(!(await inspect()).publications.some(link => link.id === form.id));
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
  const anonymous = await ok<import("@open-workspace/core/access-review").AccessReviewByPersonResult>(
    "authorization.review.byPerson", { userId: "bob", resourceType: "forms.response" }, ada);
  assert.ok(!anonymous.entries.some(entry => entry.resource.id === first.response.id));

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

  const questionDefaults = {
    sectionTitle: null, gridRows: null, gridColumns: null,
    scaleMin: null, scaleMax: null, scaleMinLabel: null, scaleMaxLabel: null,
    ratingMax: null, ratingIcon: null, currencyCode: null,
  };
  const draftAnswer = JSON.stringify({
    title: "Team Offsite RSVP",
    description: "Let us know your travel and dietary needs.",
    questions: [
      { ...questionDefaults, sectionTitle: "Registration", title: "Full name", type: "short_answer", description: null, required: true, options: null, points: null, correctAnswers: null },
      { ...questionDefaults, sectionTitle: "Meals", title: "Dietary preference", type: "multiple_choice", description: null, required: true, options: ["None", "Vegetarian", "Vegan"], points: null, correctAnswers: null },
    ],
  });
  await scriptModel([
    { text: draftAnswer },
    { text: draftAnswer },
    {
      text: JSON.stringify({
        questions: [
          { ...questionDefaults, title: "T-shirt size", type: "dropdown", description: null, required: false, options: ["S", "M", "L", "XL"], points: null, correctAnswers: null },
        ],
      }),
    },
    { text: JSON.stringify({ options: ["vegan", "Gluten-free", " Gluten-free "] }) },
    {
      text: JSON.stringify({
        overview: "Respondents requested faster forms.",
        themes: [{ theme: "Performance", answers: [1, 1, 99] }],
      }),
    },
  ]);

  const fileIds = async () => (await ok<{ id: string }[]>("drive.file.list", {}, ada)).map((f) => f.id).sort();
  const beforePreview = await fileIds();
  const preview = await ok<{ draft: { title: string }; form?: FormDefinition }>("forms.ai.draft", {
    prompt: "Preview a team offsite RSVP form",
    create: false,
  }, ada);
  assert.equal(preview.draft.title, "Team Offsite RSVP");
  assert.equal(preview.form, undefined);
  assert.deepEqual(await fileIds(), beforePreview, "preview creates neither the form nor its smart table");

  const drafted = await ok<{ draft: { title: string; sections: { title: string; nextAction: { kind: string } }[]; questions: unknown[] }; form?: FormDefinition }>("forms.ai.draft", {
    prompt: "Create a team offsite RSVP form with dietary preferences",
    create: true,
  }, ada);
  assert.equal(drafted.draft.title, "Team Offsite RSVP");
  assert.equal(drafted.draft.questions.length, 2);
  assert.deepEqual(drafted.draft.sections.map((s) => [s.title, s.nextAction.kind]), [
    ["Registration", "continue"], ["Meals", "submit"],
  ]);
  assert.ok(drafted.form?.baseFileId, "AI-drafted form creates bound smart table");

  const suggested = await ok<{ questions: { title: string }[] }>("forms.ai.suggest", {
    formId: drafted.form!.id,
    goal: "swag sizing",
  }, ada);
  assert.equal(suggested.questions[0]?.title, "T-shirt size");

  const optionRequest = { formId: drafted.form!.id, questionId: drafted.form!.questions[1].id, goal: "Additional dietary options" };
  const options = await ok<{ options: string[]; questions: unknown[] }>("forms.ai.suggest", optionRequest, ada);
  assert.deepEqual(options.options, ["Gluten-free"]);
  assert.deepEqual(options.questions, []);
  const unchanged = await ok<{ form: FormDefinition }>("forms.form.get", { id: drafted.form!.id }, ada);
  assert.equal(unchanged.form.version, drafted.form!.version);
  assert.deepEqual(unchanged.form.questions[1].options, drafted.form!.questions[1].options);

  const summarized = await ok<{ overview: string; themes: { theme: string; count: number }[] }>("forms.ai.summarize", {
    formId: created.value.id,
  }, ada);
  assert.match(summarized.overview, /faster forms/i);
  assert.equal(summarized.themes[0]?.theme, "Performance");
  assert.equal(summarized.themes[0]?.count, 1);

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

// ---------------------------------------------------------------------------
// Security Regression Suite A (Findings #1, #2, #10, #11, #16):
// Anonymous outbox/notification/upload hygiene, guest & service account
// audience/availability guards, authorization.register resolvers, non-editor
// view redaction, and Drive file trashing on form deletion.
// ---------------------------------------------------------------------------
copilotScenario("BP56 Security A: anonymous envelope hygiene (#1), guest/service/label/policy enforcement (#2), authorization resolvers (#10), view redaction (#11), and Drive delete cleanup (#16)", async (context, db) => {
  const ws = await setupWorkspace(context, db);
  const { ada, bob, carol, ok, capability, setSetting, call, database, authorization, mcp } = ws;
  const guest = await ws.person("guest-ext", "guest");
  const dave = await ws.person("dave", "member");

  // Finding #1: Anonymous internal form with notifyOwners + file_upload must NEVER leak actorid in outbox, notifications, or upload rows!
  const anonForm = await ok<FormDefinition>("forms.form.create", {
    title: "Whistleblower Drop",
    sections: [{ id: "s1", title: "Report", order: 0, nextAction: { kind: "submit" } }],
    questions: [
      { id: "q-text", sectionId: "s1", order: 0, type: "short_answer", title: "Note", required: true },
      { id: "q-file", sectionId: "s1", order: 1, type: "file_upload", title: "Evidence", required: false },
    ],
    publishing: {
      audience: { kind: "organization" },
      collectIdentity: "do_not_collect",
      anonymousInternal: true,
      limitOneResponse: true,
      notifyOwners: true,
    },
  }, ada);
  await ok("forms.form.publish", { id: anonForm.id, audience: { kind: "organization" } }, ada);

  const anonUpload = await call("POST", `/workspace-api/forms/${encodeURIComponent(anonForm.id)}/uploads`, {
    questionId: "q-file",
    fileName: "evidence.txt",
    mediaType: "text/plain",
    contentBase64: Buffer.from("Confidential note").toString("base64"),
  }, bob);
  assert.equal(anonUpload.status, 200, JSON.stringify(anonUpload.body));

  const anonUploadsInDb = await database.forms.listUploadsForForm("default", anonForm.id);
  assert.equal(anonUploadsInDb.length, 1);
  assert.match(anonUploadsInDb[0].uploadedBy, /^anon:[0-9a-f]{32}$/, "anonymous upload stores keyed HMAC tag, never raw user id");
  assert.equal(anonUploadsInDb[0].uploadedBy.includes("bob"), false);

  const anonSubmitted = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: anonForm.id,
    answers: { "q-text": "Safety concern", "q-file": [anonUpload.body] },
  }, bob);
  assert.equal(anonSubmitted.response.respondentUserId, null);

  // Check actual outbox envelope `actorid`!
  const outboxRows = await database.work.outbox.list({ workspace: "default", type: "forms.response.submitted", limit: 20 });
  const anonEnvelope = outboxRows.find((e) => (e.data as Record<string, unknown>).responseId === anonSubmitted.response.id);
  assert.ok(anonEnvelope, "forms.response.submitted outbox envelope exists");
  assert.equal(anonEnvelope.actorid, "anonymous-respondent", "outbox actorid must be anonymized for anonymous internal forms");
  assert.equal(JSON.stringify(anonEnvelope).includes("bob"), false, "no respondent id anywhere in outbox envelope");

  // Check Ada's notification inbox — must not leak Bob's identity!
  const adaNotifs = await ok<{ notifications: Record<string, unknown>[] }>("notifications.notification.list", {}, ada);
  const formNotif = adaNotifs.notifications.find((n) => n.app === "forms" && n.category === "response");
  assert.ok(formNotif, "owner notification created");
  assert.equal(JSON.stringify(formNotif).includes("bob"), false, "owner notification must not leak anonymous respondent id");

  // Finding #2: External guests & non-admin service accounts refused on authoring/policy/templates & organization audience!
  for (const capId of ["forms.policy.get", "forms.templates.list"]) {
    assert.equal((await capability(capId, {}, guest)).status, 403, `guest must be refused on ${capId}`);
  }
  assert.equal((await capability("forms.form.create", { title: "Guest Form" }, guest)).status, 403);
  assert.equal((await capability("forms.form.update", { id: anonForm.id, title: "X" }, guest)).status, 403);
  assert.equal((await capability("forms.form.publish", { id: anonForm.id, audience: { kind: "organization" } }, guest)).status, 403);
  assert.equal((await capability("forms.form.unpublish", { id: anonForm.id }, guest)).status, 403);
  assert.equal((await capability("forms.form.delete", { id: anonForm.id }, guest)).status, 403);
  assert.equal((await capability("forms.sheet.link", { id: anonForm.id }, guest)).status, 403);

  // Guest cannot see or submit an "organization" audience form!
  assert.equal((await capability("forms.form.get", { id: anonForm.id }, guest)).status, 404);
  assert.equal((await capability("forms.response.submit", { formId: anonForm.id, answers: { "q-text": "Guest bypass" } }, guest)).status, 403);

  // Non-admin service account cannot see/submit an "organization" form, read policy, create forms, or see authoring tools in MCP!
  const svcIssue = await ok<{ account: { id: string }; credential: { secret: string } }>(
    "identity.serviceaccount.create",
    { name: "Forms Sync Bot", purpose: "External sync", responsible: "ada" },
    ada,
  );
  const basicAuth = `Basic ${Buffer.from(`${encodeURIComponent(svcIssue.account.id)}:${encodeURIComponent(svcIssue.credential.secret)}`).toString("base64")}`;
  const svcTokRes = await call(
    "POST",
    "/workspace-api/oauth/token",
    new URLSearchParams({ grant_type: "client_credentials" }).toString(),
    { "content-type": "application/x-www-form-urlencoded", authorization: basicAuth },
  );
  assert.equal(svcTokRes.status, 200, JSON.stringify(svcTokRes.body));
  const svcHeaders = bearer(svcTokRes.body.access_token as string);

  assert.equal((await capability("forms.policy.get", {}, svcHeaders)).status, 403);
  assert.equal((await capability("forms.form.create", { title: "Bot Form" }, svcHeaders)).status, 403);
  assert.equal((await capability("forms.form.get", { id: anonForm.id }, svcHeaders)).status, 404);
  assert.equal((await capability("forms.response.submit", { formId: anonForm.id, answers: { "q-text": "Bot" } }, svcHeaders)).status, 403);

  const svcToolsRes = await mcp("tools/list", {}, svcHeaders);
  const svcToolNames = ((svcToolsRes.body.result?.tools ?? []) as { name: string }[]).map((t) => t.name);
  assert.equal(svcToolNames.includes("forms_policy_get"), false, "non-admin service account hides forms_policy_get");
  assert.equal(svcToolNames.includes("forms_form_create"), false, "non-admin service account hides forms_form_create");

  // Guest in explicit `users` audience is blocked once BP30 `noExternalSharing` label is attached!
  const guestForm = await ok<FormDefinition>("forms.form.create", {
    title: "Partner Intake",
    sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Note", required: true }],
  }, ada);
  await ok("forms.form.publish", { id: guestForm.id, audience: { kind: "users", userIds: ["guest-ext"] } }, ada);
  assert.equal((await capability("forms.form.get", { id: guestForm.id }, guest)).status, 200);

  const restrictedLabel = await ok<{ id: string }>("drive.label.definition.create", {
    name: "Internal Only",
    description: "Blocks guests",
    rules: { noExternalSharing: true },
  }, ada);
  await ok("drive.file.label.set", { id: guestForm.baseFileId, labelId: restrictedLabel.id, values: {} }, ada);
  assert.equal((await capability("forms.form.get", { id: guestForm.id }, guest)).status, 404, "BP30 noExternalSharing blocks guest from users audience");
  assert.equal((await capability("forms.response.submit", { formId: guestForm.id, answers: { q1: "Blocked" } }, guest)).status, 403);

  // Revoking `forms.public.allowed` immediately blocks `"public"` audience even for signed-in non-editor callers!
  await setSetting("forms.public.allowed", true, 0);
  const pubForm = await ok<FormDefinition>("forms.form.create", {
    title: "Public Promo",
    sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Feedback", required: true }],
    publishing: { collectIdentity: "do_not_collect", limitOneResponse: false, allowEditAfterSubmit: false, anonymousInternal: false },
  }, ada);
  const publishedPub = await ok<{ form: FormDefinition }>("forms.form.publish", { id: pubForm.id, audience: { kind: "public" } }, ada);
  assert.equal((await capability("forms.form.get", { id: pubForm.id }, bob)).status, 200);
  // Public unauthenticated submit omits workspaceId & baseRecordId (Finding #11)!
  const pubSub = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(publishedPub.form.publicToken!)}/responses`, {
    answers: { q1: "Public hello" },
  }, { "x-forwarded-for": "198.51.100.12" });
  assert.equal(pubSub.status, 200, JSON.stringify(pubSub.body));
  assert.equal(pubSub.body.response.workspaceId, undefined, "public submit must omit workspaceId");
  assert.equal(pubSub.body.response.baseRecordId, undefined, "public submit must omit baseRecordId");

  await setSetting("forms.public.allowed", false, 1);
  assert.equal((await capability("forms.form.get", { id: pubForm.id }, bob)).status, 404, "revoked publicAllowed blocks signed-in public audience");
  assert.equal((await call("GET", `/workspace-api/forms/public/${encodeURIComponent(publishedPub.form.publicToken!)}`)).status, 404, "revoked publicAllowed returns uniform 404");

  // Findings #10 & #11: Authorization resolvers & non-editor view redaction!
  const quizForm = await ok<FormDefinition>("forms.form.create", {
    title: "Shared Quiz",
    sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
    questions: [{
      id: "q1", sectionId: "s1", order: 0, type: "multiple_choice", title: "2+2?", required: true,
      options: [{ id: "o1", label: "4" }, { id: "o2", label: "5" }],
      quiz: { points: 5, correctAnswers: ["4"], correctFeedback: "Nice" },
    }],
    quizConfig: { enabled: true, releaseMode: "after_review", showPointValues: false, showCorrectAnswers: false, showMissedQuestions: false },
    publishing: { audience: { kind: "users", userIds: ["dave"] }, collectIdentity: "verified" },
  }, ada);
  await ok("forms.form.publish", { id: quizForm.id, audience: { kind: "users", userIds: ["dave"] } }, ada);
  // Share base table: Bob = editor, Carol = viewer
  await ok("drive.access.grant", { id: quizForm.baseFileId, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
  await ok("drive.access.grant", { id: quizForm.baseFileId, subject: { kind: "user", id: "carol" }, role: "viewer" }, ada);

  const daveSub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: quizForm.id,
    answers: { q1: "4" },
  }, dave);
  await ok("forms.quiz.grade", { responseId: daveSub.response.id, grades: { q1: { points: 5, feedback: "Exact" } }, releaseNow: true }, ada);

  // Verify `authorization.check` on `forms.form` & `forms.response` (Finding #10)!
  const ctxFor = (id: string) => ({
    workspace: "default",
    actor: { id, name: id, kind: "person" as const },
    role: "member" as const,
    scopes: ["read", "write"] as ("read" | "write")[],
    channel: "http" as const,
    requestId: `req-${id}`,
  });
  const bobFormReach = await authorization.check(ctxFor("bob"), { workspace: "default", type: "forms.form", id: quizForm.id }, "edit");
  assert.equal(bobFormReach.capabilities.canEdit, true, "shared-table editor resolves canEdit on forms.form");
  const carolFormReach = await authorization.check(ctxFor("carol"), { workspace: "default", type: "forms.form", id: quizForm.id }, "read");
  assert.equal(carolFormReach.capabilities.canRead, true, "shared-table viewer resolves canRead on forms.form");
  assert.equal(carolFormReach.capabilities.canEdit, false, "shared-table viewer does NOT resolve canEdit on forms.form");
  await assert.rejects(() => authorization.check(ctxFor("dave"), { workspace: "default", type: "forms.form", id: quizForm.id }, "read"));

  const daveRespReach = await authorization.check(ctxFor("dave"), { workspace: "default", type: "forms.response", id: daveSub.response.id }, "read");
  assert.equal(daveRespReach.capabilities.canRead, true, "respondent resolves canRead on their own non-anonymous forms.response");
  assert.equal(daveRespReach.capabilities.canEdit, false);
  await assert.rejects(() => authorization.check(ctxFor("guest-ext"), { workspace: "default", type: "forms.response", id: daveSub.response.id }, "read"));

  // Verify reader & respondent redaction (Finding #11)!
  const carolGet = await ok<{ mode: string; form: FormDefinition }>("forms.form.get", { id: quizForm.id }, carol);
  assert.equal(carolGet.mode, "reader");
  assert.equal(carolGet.form.publicToken, null, "reader view redacts publicToken");
  assert.equal(carolGet.form.uploadFolderId, null, "reader view redacts uploadFolderId");
  assert.equal((carolGet.form.publishing as { audience: { userIds?: unknown } }).audience.userIds, undefined, "reader view redacts audience userIds");
  assert.equal((carolGet.form.questions[0].quiz as { correctAnswers?: unknown } | undefined)?.correctAnswers, undefined, "reader view strips quiz answer keys");

  const carolList = await ok<{ forms: { id: string; role: string; publicToken?: string | null }[] }>("forms.form.list", {}, carol);
  const carolQuizItem = carolList.forms.find((f) => f.id === quizForm.id);
  assert.equal(carolQuizItem?.role, "reader");
  assert.equal(carolQuizItem?.publicToken, null);

  const daveGet = await ok<{ respondentForm: { questions: { baseFieldId?: string }[] } }>("forms.form.get", { id: quizForm.id }, dave);
  assert.equal(daveGet.respondentForm.questions[0].baseFieldId, undefined, "respondent view strips baseFieldId");

  const daveResp = await ok<FormResponseView>("forms.response.get", { id: daveSub.response.id }, dave);
  assert.equal(daveResp.manualGrades, undefined, "respondent response view strips manualGrades (incl. gradedBy)");
  assert.equal(daveResp.scorePossible, undefined, "respondent response view omits scorePossible when showPointValues is false");

  // Finding #16: Deleting a form trashes its `kind: "form"` Drive file so no orphan remains!
  await ok("forms.form.delete", { id: pubForm.id }, ada);
  const trashedMeta = await call("GET", `/workspace-api/files/${encodeURIComponent(pubForm.fileId)}`, undefined, ada);
  assert.equal(trashedMeta.status, 200);
  assert.equal(typeof trashedMeta.body.trashedAt, "number", "deleted form's Drive catalog entry must be trashed");
  const activeDriveFiles = await ok<{ id: string }[]>("drive.file.list", {}, ada);
  assert.equal(activeDriveFiles.some((f) => f.id === pubForm.fileId), false, "trashed form file must not appear in active Drive list");
});

// ---------------------------------------------------------------------------
// Security Regression Suite B (Findings #3, #4, #7, #8, #9, #14):
// ReDoS vectors, live collaboration sync & record-lock bypasses (reshape +
// delete), XSS URL rejection, prefillableQuestionIds: [], graded quiz edits,
// respondentInputEmail validation, allowOther cap, and atomic maxResponses.
// ---------------------------------------------------------------------------
copilotScenario("BP56 Security B: ReDoS (#3), collaboration & record-lock bypasses (#4), XSS URLs (#7), prefill empty allowlist (#8), graded edit & email validation (#9), allowOther & atomic maxResponses (#14)", async (context, db) => {
  const { ada, bob, carol, ok, capability, call, collaboration } = await setupWorkspace(context, db, {
    WORKSPACE_MODULES: `${MODULES},exchange`,
  });

  // Finding #3: All exponential & polynomial ReDoS bypass vectors rejected at form creation!
  for (const unsafe of ["(\\w?\\w?)+!$", "((a|aa))+$", "\\w+\\w+\\w+\\w+\\w+!$", "a+a+a+a+a+!$", "^(?<x>a+)\\k<x>+$"]) {
    const res = await capability("forms.form.create", {
      title: "Bad Regex",
      sections: [{ id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" } }],
      questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Code", required: true, validation: { pattern: unsafe } }],
    }, ada);
    assert.equal(res.status, 400, `unsafe regex ${unsafe} must be rejected`);
  }

  // Finding #7: javascript: URLs in theme.headerImageUrl and layoutBlocks[].url rejected!
  const xssHeader = await capability("forms.form.create", {
    title: "XSS Header",
    theme: { headerImageUrl: "javascript:alert(1)" },
  }, ada);
  assert.equal(xssHeader.status, 400);

  const xssBlock = await capability("forms.form.create", {
    title: "XSS Block",
    sections: [{
      id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" },
      layoutBlocks: [{ id: "b1", kind: "video", url: "javascript:alert(1)" }],
    }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Q1", required: false }],
  }, ada);
  assert.equal(xssBlock.status, 400);

  // Finding #4: Live collaboration + locked quiz records block office.base.write, office.base.reshape (delete_field/delete_table), AND forms.response.delete!
  const quiz = await ok<FormDefinition>("forms.form.create", {
    title: "Collab Locked Quiz",
    sections: [{ id: "s1", title: "Exam", order: 0, nextAction: { kind: "submit" } }],
    questions: [{
      id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Answer", required: true,
      quiz: { points: 10, manualGrading: true },
    }],
    quizConfig: { enabled: true, releaseMode: "after_review", lockRecordsOnGrade: true },
    publishing: {
      audience: { kind: "organization" },
      collectIdentity: "verified",
      allowEditAfterSubmit: true,
      prefillableQuestionIds: [],
    },
  }, ada);
  await ok("forms.form.publish", { id: quiz.id, audience: { kind: "organization" } }, ada);

  // Finding #8: Empty prefillableQuestionIds: [] blocks ALL prefill params and is exposed on RespondentFormView!
  const bobQuizGet = await ok<{ respondentForm: { prefillableQuestionIds?: string[] } }>("forms.form.get", { id: quiz.id }, bob);
  assert.deepEqual(bobQuizGet.respondentForm.prefillableQuestionIds, []);
  const emptyPrefill = await call("POST", `/workspace-api/forms/${encodeURIComponent(quiz.id)}/prefill`, {
    values: { q1: "Injected" },
  }, bob);
  assert.equal(emptyPrefill.status, 200);
  assert.equal(emptyPrefill.body.query, "", "prefillableQuestionIds: [] must disallow all questions");

  const sub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: quiz.id,
    answers: { q1: "Initial answer" },
  }, bob);
  // Under live collaboration (`exchange`), office.base.read sees the submitted record!
  const collabRead = await ok<{ records: { id: string }[] }>("office.base.read", { id: quiz.baseFileId, table: quiz.tableId }, ada);
  assert.ok(collabRead.records.some((r) => r.id === sub.response.baseRecordId), "OFFICE_FORMS_PORT write synced into live collaboration");

  await ok("forms.quiz.grade", { responseId: sub.response.id, grades: { q1: { points: 8 } }, releaseNow: true }, ada);

  // Locked record refuses: office.base.write, office.base.reshape (delete_field & delete_table), AND forms.response.delete!
  assert.equal((await capability("office.base.write", {
    id: quiz.baseFileId,
    table: quiz.tableId,
    records: [{ id: sub.response.baseRecordId, values: { Answer: "Tampered" } }],
  }, ada)).status, 403);
  assert.equal((await capability("office.base.reshape", {
    id: quiz.baseFileId,
    change: "delete_field",
    table: quiz.tableId,
    field: quiz.questions[0].baseFieldId,
  }, ada)).status, 403, "delete_field must be refused when table has locked records");
  assert.equal((await capability("office.base.reshape", {
    id: quiz.baseFileId,
    change: "delete_table",
    table: quiz.tableId,
  }, ada)).status, 403, "delete_table must be refused when table has locked records");
  assert.equal((await capability("forms.response.delete", { id: sub.response.id }, ada)).status, 403, "locked response cannot be deleted");

  // Round 2 Issue #2: Direct collaboration JSON1 enforcement on locked table:
  // (a) Add an unlocked empty field, then verify deleting that empty field via collaboration is REFUSED;
  // (b) Editing the locked record via collaboration is REFUSED;
  // (c) Raw cellData edit via collaboration is REFUSED;
  // (d) Inserting AND editing an unlocked record whose cell text contains the locked record's 6-char ID SUCCEEDS!
  assert.ok(collaboration, "collaboration service active with exchange module");
  const addedEmpty = await ok<{ fields: { id: string; name: string }[] }>("office.base.reshape", {
    id: quiz.baseFileId,
    change: "add_field",
    table: quiz.tableId,
    name: "EmptyCol",
    type: "text",
  }, ada);
  const emptyFieldId = addedEmpty.fields.find((f) => f.name === "EmptyCol")!.id;
  const adaCollabCaller = {
    workspace: "default",
    user: "ada",
    context: {
      workspace: "default",
      actor: { id: "ada", name: "ada", kind: "person" as const },
      role: "owner" as const,
      scopes: ["read", "write"] as ("read" | "write")[],
      channel: "http" as const,
      requestId: "req-collab-lock-test",
    },
  };
  const snapBefore = await collaboration.read(adaCollabCaller, quiz.baseFileId);
  const tableSnap = (snapBefore.snapshot as {
    tables: Record<string, { fieldOrder: string[]; fields: Record<string, unknown> }>;
  }).tables[quiz.tableId];
  const emptyIdx = tableSnap.fieldOrder.indexOf(emptyFieldId);
  assert.ok(emptyIdx >= 0);

  // (a) Deleting an empty field on a table with locked records via direct collaboration JSON1 MUST be refused!
  await assert.rejects(
    () => collaboration.submit(
      adaCollabCaller,
      quiz.baseFileId,
      [{
        id: "base.mutation.apply-base-json1",
        params: {
          unitId: quiz.baseFileId,
          op: [
            "tables",
            quiz.tableId,
            ["fieldOrder", emptyIdx, { r: emptyFieldId }],
            ["fields", emptyFieldId, { r: tableSnap.fields[emptyFieldId] }],
          ],
        },
      }],
      snapBefore.revision,
    ),
    /locked|permission/i,
    "deleting an empty field on a locked table via collaboration must be refused",
  );

  // (b) Editing the locked record directly via collaboration JSON1 MUST be refused!
  await assert.rejects(
    () => collaboration.submit(
      adaCollabCaller,
      quiz.baseFileId,
      [{
        id: "base.mutation.apply-base-json1",
        params: {
          unitId: quiz.baseFileId,
          op: [
            "tables",
            quiz.tableId,
            ["records", sub.response.baseRecordId, "values", quiz.questions[0].baseFieldId!, { r: "Initial answer", i: "Collab tampered" }],
          ],
        },
      }],
      snapBefore.revision,
    ),
    /locked|permission/i,
    "editing a locked record via collaboration must be refused",
  );

  // (c) Raw cellData edit without unlocked record mutation MUST be refused!
  await assert.rejects(
    () => collaboration.submit(
      adaCollabCaller,
      quiz.baseFileId,
      [{
        id: "base.mutation.apply-base-json1",
        params: {
          unitId: quiz.baseFileId,
          op: ["tables", quiz.tableId, "cellData", "0", "1", { i: { v: "CellData bypass", t: 1 } }],
        },
      }],
      snapBefore.revision,
    ),
    /locked|permission/i,
    "raw cellData edit on locked table must be refused",
  );

  // (d) Inserting AND editing an unlocked record whose text contains the locked record's 6-char ID SUCCEEDS!
  const lockedSixCharId = sub.response.baseRecordId;
  const insertedWithLockedMention = await ok<{ records: { id: string; values: Record<string, unknown> }[] }>(
    "office.base.write",
    {
      id: quiz.baseFileId,
      table: quiz.tableId,
      records: [{ values: { Answer: `Follow-up referencing ${lockedSixCharId}` } }],
    },
    ada,
  );
  const unlockedRecId = insertedWithLockedMention.records[0].id;
  assert.notEqual(unlockedRecId, lockedSixCharId);
  const editedWithLockedMention = await ok<{ records: { id: string; values: Record<string, unknown> }[] }>(
    "office.base.write",
    {
      id: quiz.baseFileId,
      table: quiz.tableId,
      records: [{ id: unlockedRecId, values: { Answer: `Edited note still mentioning ${lockedSixCharId}` } }],
    },
    ada,
  );
  assert.equal(editedWithLockedMention.records[0].values.Answer, `Edited note still mentioning ${lockedSixCharId}`);

  // Round 3 Issue #2: Piggybacking locked row "0" `cellData` onto an unlocked record edit via live collaboration MUST be refused!
  const snapAfterUnlock = await collaboration.read(adaCollabCaller, quiz.baseFileId);
  await assert.rejects(
    () => collaboration.submit(
      adaCollabCaller,
      quiz.baseFileId,
      [{
        id: "base.mutation.apply-base-json1",
        params: {
          unitId: quiz.baseFileId,
          op: [
            "tables",
            quiz.tableId,
            ["cellData", "0", "1", { i: { v: "Piggyback tamper on locked row 0", t: 1 } }],
            ["records", unlockedRecId, ["updatedAt", { r: 1, i: 2 }]],
          ],
        },
      }],
      snapAfterUnlock.revision,
    ),
    /locked|permission/i,
    "piggybacking locked row 0 cellData onto an unlocked record edit must be refused",
  );

  // Round 3 Issue #3: Submitting an `allowOther: true` custom choice on a form whose table already has locked records MUST succeed under live collaboration!
  const lockedChoiceQuiz = await ok<FormDefinition>("forms.form.create", {
    title: "Locked Choice With AllowOther",
    sections: [{ id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" } }],
    questions: [{
      id: "q-other", sectionId: "s1", order: 0, type: "multiple_choice", title: "Track", required: true,
      allowOther: true,
      options: [{ id: "o1", label: "Frontend" }, { id: "o2", label: "Backend" }],
      quiz: { points: 5, correctAnswers: ["Frontend"] },
    }],
    quizConfig: { enabled: true, releaseMode: "immediately", lockRecordsOnGrade: true },
    publishing: { audience: { kind: "organization" }, collectIdentity: "verified" },
  }, ada);
  await ok("forms.form.publish", { id: lockedChoiceQuiz.id, audience: { kind: "organization" } }, ada);
  // First response is immediately graded & locked read-only in the smart table.
  const firstLocked = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: lockedChoiceQuiz.id,
    answers: { "q-other": "Frontend" },
  }, bob);
  assert.equal(firstLocked.response.recordLocked, true);
  // Second response supplies a brand-new `allowOther` choice -> strictly additive `config.options` append succeeds!
  const otherSubmitted = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: lockedChoiceQuiz.id,
    answers: { "q-other": "Platform Security" },
  }, carol);
  assert.equal(otherSubmitted.response.answers["q-other"], "Platform Security");

  // Round 2 Issue #4: Concurrent immediately-released quiz submissions (maxResponses: 1 AND limitOneResponse: true)
  // MUST leave strictly 1 record in the bound smart table (zero locked orphans)!
  const immediateQuiz = await ok<FormDefinition>("forms.form.create", {
    title: "Immediate Release Concurrent Quiz",
    sections: [{ id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" } }],
    questions: [{
      id: "q-mc", sectionId: "s1", order: 0, type: "multiple_choice", title: "2+2?", required: true,
      options: [{ id: "o1", label: "4" }, { id: "o2", label: "5" }],
      quiz: { points: 5, correctAnswers: ["4"] },
    }],
    quizConfig: { enabled: true, releaseMode: "immediately", lockRecordsOnGrade: true, showPointValues: true },
    publishing: { audience: { kind: "organization" }, collectIdentity: "verified", maxResponses: 1, limitOneResponse: true },
  }, ada);
  await ok("forms.form.publish", { id: immediateQuiz.id, audience: { kind: "organization" } }, ada);

  const quizBurst = await Promise.allSettled([
    capability("forms.response.submit", { formId: immediateQuiz.id, answers: { "q-mc": "4" } }, bob),
    capability("forms.response.submit", { formId: immediateQuiz.id, answers: { "q-mc": "4" } }, bob),
    capability("forms.response.submit", { formId: immediateQuiz.id, answers: { "q-mc": "4" } }, carol),
    capability("forms.response.submit", { formId: immediateQuiz.id, answers: { "q-mc": "4" } }, ada),
  ]);
  const quizStatuses = quizBurst.map((r) => (r.status === "fulfilled" ? r.value.status : -1));
  assert.equal(quizStatuses.filter((s) => s === 200).length, 1, `strictly 1 immediate quiz submission may succeed, got ${JSON.stringify(quizStatuses)}`);
  const immediateList = await ok<{ total: number }>("forms.response.list", { formId: immediateQuiz.id }, ada);
  assert.equal(immediateList.total, 1);
  const immediateBase = await ok<{ records: { id: string }[] }>("office.base.read", { id: immediateQuiz.baseFileId, table: immediateQuiz.tableId }, ada);
  assert.equal(immediateBase.records.length, 1, "immediately-released quiz rollback must leave strictly 1 smart-table record (zero locked orphans)");

  // Finding #9: Graded quiz with lockRecordsOnGrade: false STILL refuses respondent edits + validates respondentInputEmail!
  const unlockedQuiz = await ok<FormDefinition>("forms.form.create", {
    title: "Graded No-Lock Quiz",
    sections: [{ id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Essay", required: true, quiz: { points: 10, manualGrading: true } }],
    quizConfig: { enabled: true, releaseMode: "after_review", lockRecordsOnGrade: false },
    publishing: { audience: { kind: "organization" }, collectIdentity: "respondent_input", allowEditAfterSubmit: true },
  }, ada);
  await ok("forms.form.publish", { id: unlockedQuiz.id, audience: { kind: "organization" } }, ada);

  const sub2 = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: unlockedQuiz.id,
    answers: { q1: "Draft 1" },
    respondentInputEmail: "bob@example.com",
  }, bob);
  // Before grading, invalid email on updateOwnResponse is refused (400)!
  const badEmailUpdate = await capability("forms.response.update", {
    id: sub2.response.id,
    answers: { q1: "Draft 2" },
    respondentInputEmail: "not-an-email",
  }, bob);
  assert.equal(badEmailUpdate.status, 400);

  // After manual grading (gradeStatus: "graded"), updateOwnResponse is refused (403) even when recordLocked is false!
  await ok("forms.quiz.grade", { responseId: sub2.response.id, grades: { q1: { points: 9 } }, releaseNow: false }, ada);
  const editAfterGrade = await capability("forms.response.update", {
    id: sub2.response.id,
    answers: { q1: "Tampered after grade" },
    respondentInputEmail: "bob@example.com",
  }, bob);
  assert.equal(editAfterGrade.status, 403);

  // Finding #14: allowOther length cap (<= 200 chars) + atomic maxResponses enforcement!
  const cappedForm = await ok<FormDefinition>("forms.form.create", {
    title: "Limited Capacity",
    sections: [{ id: "s1", title: "S1", order: 0, nextAction: { kind: "submit" } }],
    questions: [{
      id: "q-choice", sectionId: "s1", order: 0, type: "multiple_choice", title: "Pick", required: true, allowOther: true,
      options: [{ id: "o1", label: "Alpha" }],
    }],
    publishing: { audience: { kind: "organization" }, maxResponses: 1 },
  }, ada);
  await ok("forms.form.publish", { id: cappedForm.id, audience: { kind: "organization" } }, ada);

  const hugeOther = await capability("forms.response.submit", {
    formId: cappedForm.id,
    answers: { "q-choice": "x".repeat(250) },
  }, bob);
  assert.equal(hugeOther.status, 400, "allowOther text > 200 chars must be rejected");

  // Concurrent submissions against maxResponses: 1 -> at most 1 succeeds and Base table has exactly 1 record!
  const [rBob, rCarol] = await Promise.all([
    capability("forms.response.submit", { formId: cappedForm.id, answers: { "q-choice": "Alpha" } }, bob),
    capability("forms.response.submit", { formId: cappedForm.id, answers: { "q-choice": "Alpha" } }, carol),
  ]);
  const statuses = [rBob.status, rCarol.status].sort();
  assert.deepEqual(statuses, [200, 403], `concurrent maxResponses:1 must admit exactly 1, got ${JSON.stringify(statuses)}`);
  const cappedList = await ok<{ total: number }>("forms.response.list", { formId: cappedForm.id }, ada);
  assert.equal(cappedList.total, 1);
  const cappedBase = await ok<{ records: { id: string }[] }>("office.base.read", { id: cappedForm.baseFileId, table: cappedForm.tableId }, ada);
  assert.equal(cappedBase.records.length, 1, "compensating delete removes any overshot Base record");
});

// ---------------------------------------------------------------------------
// Security Regression Suite C (Findings #5, #6, #12):
// Challenge HMAC enforcement, guarded & rate-limited `/challenge`, creator
// group `forms.public.allowed` override + uniform 404 oracle prevention,
// file upload IDOR, reuse, spoofed metadata, >1 MB upload, active-MIME
// neutralization, invalid base64/filename, and Shared Drive form uploads.
// ---------------------------------------------------------------------------
copilotScenario("BP56 Security C: challenge HMAC & rate-limited /challenge (#5), creator policy override & uniform 404 (#12), upload IDOR/spoofing/MIME/>1MB/Shared Drive (#6)", async (context, db) => {
  const { ada, bob, carol, ok, capability, setSetting, call, sweepFormsRetention } = await setupWorkspace(context, db);

  // Finding #5 & #12: Creator's group override disables public forms -> uniform 404 across GET, /challenge, /responses!
  await setSetting("forms.public.allowed", true, 0);
  await setSetting("forms.public.challengeAfter", 1, 0);
  await setSetting("forms.public.rateLimitPerIpPerMinute", 2, 0);

  const bobPub = await ok<FormDefinition>("forms.form.create", {
    title: "Bob Public Form",
    sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Note", required: true }],
    publishing: { collectIdentity: "do_not_collect", limitOneResponse: false, allowEditAfterSubmit: false, anonymousInternal: false },
  }, bob);
  const pubRes = await ok<{ form: FormDefinition }>("forms.form.publish", { id: bobPub.id, audience: { kind: "public" } }, bob);
  const token = pubRes.form.publicToken!;

  // Hit challenge threshold (1st submit succeeds, 2nd triggers challenge).
  const ip = { "x-forwarded-for": "198.51.100.55" };
  assert.equal((await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, { answers: { q1: "First" } }, ip)).status, 200);
  const chNeed = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, { answers: { q1: "Second" } }, ip);
  assert.equal(chNeed.status, 412);
  const ch = chNeed.body.detail.challenge as { nonce: string; prompt: string; token: string };
  const rightAnswer = solveMathPrompt(ch.prompt);

  // Forged HMAC token MUST be rejected (412) even with the CORRECT math answer!
  const forged = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, {
    answers: { q1: "Forged token" },
    challenge: { nonce: ch.nonce, token: "forged-invalid-hmac-token", answer: rightAnswer },
  }, ip);
  assert.equal(forged.status, 412, "forged HMAC challenge token must be rejected even with correct answer");

  // Rate limit on POST /challenge itself (limit = 2/min for fresh IP -> 3rd gets 429)!
  const chIp = { "x-forwarded-for": "198.51.100.66" };
  assert.equal((await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/challenge`, undefined, chIp)).status, 200);
  assert.equal((await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/challenge`, undefined, chIp)).status, 200);
  assert.equal((await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/challenge`, undefined, chIp)).status, 429);

  // Round 2 Issue #3: Concurrent unchallenged public burst MUST respect `publicChallengeAfter = 2`!
  await setSetting("forms.public.challengeAfter", 2, 1);
  await setSetting("forms.public.rateLimitPerIpPerMinute", 10, 1);
  const burstIp = { "x-forwarded-for": "198.51.100.91" };
  const burstResults = await Promise.allSettled(
    Array.from({ length: 6 }, (_, idx) =>
      call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, { answers: { q1: `Burst ${idx}` } }, burstIp),
    ),
  );
  const burstStatuses = burstResults.map((r) => (r.status === "fulfilled" ? r.value.status : -1));
  const burstOk = burstStatuses.filter((s) => s === 200).length;
  const burstChallenged = burstStatuses.filter((s) => s === 412).length;
  assert.ok(burstOk <= 2 && burstOk >= 1, `at most 2 concurrent unchallenged submissions may succeed (got ${JSON.stringify(burstStatuses)})`);
  assert.equal(burstOk + burstChallenged, 6, `all remaining burst submissions must require a challenge (got ${JSON.stringify(burstStatuses)})`);

  // Creator group policy sets `forms.public.allowed = false` for Bob -> uniform 404 on GET, /challenge, /responses!
  const restrictedGroup = await ok<{ id: string }>("organization.group.save", { name: "No Public Publishing" }, ada);
  await ok("organization.group.add", { id: restrictedGroup.id, kind: "user", member: "bob" }, ada);
  await setSetting("forms.public.allowed", false, 0, { groupId: restrictedGroup.id });

  const unknownRes = await call("GET", "/workspace-api/forms/public/nonexistent-token-xyz");
  const blockedGet = await call("GET", `/workspace-api/forms/public/${encodeURIComponent(token)}`);
  const blockedCh = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/challenge`, undefined, { "x-forwarded-for": "198.51.100.70" });
  const blockedSub = await call("POST", `/workspace-api/forms/public/${encodeURIComponent(token)}/responses`, { answers: { q1: "Blocked" } }, { "x-forwarded-for": "198.51.100.70" });
  assert.equal(blockedGet.status, 404);
  assert.equal(blockedGet.body.message, unknownRes.body.message, "disabled policy must return identical 404 to unknown token");
  assert.equal(blockedCh.status, 404);
  assert.equal(blockedSub.status, 404);

  // Finding #6: File upload hardening + Shared Drive form!
  const teamDrive = await ok<{ id: string }>("drive.drive.create", { name: "Shared Operations Drive" }, ada);
  const uploadForm = await ok<FormDefinition>("forms.form.create", {
    title: "Shared Drive Uploads",
    folder: teamDrive.id,
    sections: [{ id: "s1", title: "Files", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q-file", sectionId: "s1", order: 0, type: "file_upload", title: "Attachment", required: true }],
  }, ada);
  await ok("forms.form.publish", { id: uploadForm.id, audience: { kind: "organization" } }, ada);

  // Invalid base64 rejected (400)
  const badB64 = await call("POST", `/workspace-api/forms/${encodeURIComponent(uploadForm.id)}/uploads`, {
    questionId: "q-file",
    fileName: "doc.txt",
    mediaType: "text/plain",
    contentBase64: "!!!not-base64!!!",
  }, bob);
  assert.equal(badB64.status, 400);

  // Traversal / bidi override filenames rejected (400)
  for (const badName of ["..", "../secret.txt", "invoice\u202epdf.exe", "bad\u0000name.txt"]) {
    const res = await call("POST", `/workspace-api/forms/${encodeURIComponent(uploadForm.id)}/uploads`, {
      questionId: "q-file",
      fileName: badName,
      mediaType: "text/plain",
      contentBase64: Buffer.from("hello").toString("base64"),
    }, bob);
    assert.equal(res.status, 400, `filename ${JSON.stringify(badName)} must be rejected`);
  }

  // Active-content MIME types (`text/html`, `image/svg+xml`) neutralized to `application/octet-stream`!
  const htmlUp = await call("POST", `/workspace-api/forms/${encodeURIComponent(uploadForm.id)}/uploads`, {
    questionId: "q-file",
    fileName: "page.html",
    mediaType: "text/html",
    contentBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
  }, bob);
  assert.equal(htmlUp.status, 200, JSON.stringify(htmlUp.body));
  assert.equal(htmlUp.body.mediaType, "application/octet-stream", "text/html upload must be neutralized");

  const svgUp = await call("POST", `/workspace-api/forms/${encodeURIComponent(uploadForm.id)}/uploads`, {
    questionId: "q-file",
    fileName: "icon.svg",
    mediaType: "image/svg+xml",
    contentBase64: Buffer.from("<svg onload=alert(1)/>").toString("base64"),
  }, bob);
  assert.equal(svgUp.status, 200, JSON.stringify(svgUp.body));
  assert.equal(svgUp.body.mediaType, "application/octet-stream", "image/svg+xml upload must be neutralized");

  // >1 MB upload succeeds cleanly (previously failed Fastify's default 1 MB JSON bodyLimit!) AND works in a Shared Drive!
  const largePayload = Buffer.alloc(1_200_000, 0x41);
  const bigUp = await call("POST", `/workspace-api/forms/${encodeURIComponent(uploadForm.id)}/uploads`, {
    questionId: "q-file",
    fileName: "large-report.pdf",
    mediaType: "application/pdf",
    contentBase64: largePayload.toString("base64"),
  }, bob);
  assert.equal(bigUp.status, 200, `>1 MB upload in Shared Drive must succeed: ${JSON.stringify(bigUp.body)}`);
  assert.equal(bigUp.body.sizeBytes, 1_200_000);

  // Cross-user IDOR: Carol CANNOT attach Bob's uploadId!
  const idor = await capability("forms.response.submit", {
    formId: uploadForm.id,
    answers: { "q-file": [bigUp.body] },
  }, carol);
  assert.equal(idor.status, 400, "cross-user upload IDOR must be rejected");

  // Spoofed metadata: Bob sends forged fileName/mediaType/sizeBytes -> server overwrites with authoritative values!
  const bobSub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: uploadForm.id,
    answers: {
      "q-file": [{
        uploadId: bigUp.body.uploadId,
        driveFileId: bigUp.body.driveFileId,
        fileName: "spoofed.exe",
        mediaType: "text/html",
        sizeBytes: 1,
      }],
    },
  }, bob);
  const storedFiles = bobSub.response.answers["q-file"] as { fileName: string; mediaType: string; sizeBytes: number }[];
  assert.equal(storedFiles[0].fileName, "large-report.pdf");
  assert.equal(storedFiles[0].mediaType, "application/pdf");
  assert.equal(storedFiles[0].sizeBytes, 1_200_000);

  // Reusing an already-linked uploadId in a second response MUST be rejected!
  const reuse = await capability("forms.response.submit", {
    formId: uploadForm.id,
    answers: { "q-file": [bigUp.body] },
  }, bob);
  assert.equal(reuse.status, 400, "reusing an already-linked uploadId must be rejected");

  // -------------------------------------------------------------------------
  // Secondary department audience matching (departmentMemberUserIds covers primary + secondary!)
  const primaryDept = await ok<{ id: string }>("organization.department.create", { name: "Primary Eng" }, ada);
  const secondaryDept = await ok<{ id: string }>("organization.department.create", { name: "Secondary Security" }, ada);
  await ok("organization.member.departments.set", {
    userId: "bob",
    primaryDepartmentId: primaryDept.id,
    secondaryDepartmentIds: [secondaryDept.id],
  }, ada);
  await ok("organization.member.departments.set", {
    userId: "carol",
    primaryDepartmentId: primaryDept.id,
    secondaryDepartmentIds: [],
  }, ada);

  const secDeptForm = await ok<FormDefinition>("forms.form.create", {
    title: "Security Taskforce Survey",
    sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Status", required: true }],
  }, ada);
  await ok("forms.form.publish", {
    id: secDeptForm.id,
    audience: { kind: "departments", departments: [{ departmentId: secondaryDept.id, includeDescendants: false }] },
  }, ada);

  // Carol (not in secondaryDept) is refused with 403!
  const carolSecDenied = await capability("forms.response.submit", {
    formId: secDeptForm.id,
    answers: { q1: "Should fail" },
  }, carol);
  assert.equal(carolSecDenied.status, 403, "member outside target secondary department must be refused");

  // Bob (member via SECONDARY department) CAN read & submit cleanly!
  const bobSecSub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: secDeptForm.id,
    answers: { q1: "Secondary dept member submitted" },
  }, bob);
  assert.equal(bobSecSub.response.answers.q1, "Secondary dept member submitted");

  // -------------------------------------------------------------------------
  // BP21 Legal Hold protection on BOTH form responses AND forms.form.delete, plus locked-response sweepRetention Base cleanup!
  const hold = await ok<{ id: string }>("admin.retention.hold.create", {
    name: "Forms Audit Hold",
    app: "forms",
    targetResources: [secDeptForm.id],
    reason: "Preserve security survey responses during audit",
  }, ada);
  const reviewedDelete = async (resourceType: string, id: string) => {
    const report = await ok<import("@open-workspace/core/access-review").AccessReviewByPersonResult>(
      "authorization.review.byPerson", { userId: "ada", resourceType }, ada);
    return report.entries.find(entry => entry.resource.id === id)?.actions?.delete?.allowed;
  };
  assert.equal(await reviewedDelete("forms.response", bobSecSub.response.id), false);
  assert.equal(await reviewedDelete("forms.form", secDeptForm.id), false);
  const heldDelete = await capability("forms.response.delete", { id: bobSecSub.response.id }, ada);
  assert.equal(heldDelete.status, 403, "deleting a form response covered by an active BP21 legal hold must be refused");
  const heldFormDelete = await capability("forms.form.delete", { id: secDeptForm.id }, ada);
  assert.equal(heldFormDelete.status, 403, "deleting a form covered by an active BP21 legal hold must be refused");

  await ok("admin.retention.hold.release", { id: hold.id, reason: "Audit completed" }, ada);
  assert.equal(await reviewedDelete("forms.response", bobSecSub.response.id), true);
  const unheldDelete = await ok<{ deleted: boolean }>("forms.response.delete", { id: bobSecSub.response.id }, ada);
  assert.equal(unheldDelete.deleted, true, "deleting form response succeeds after BP21 legal hold is released");

  // Round 1 Finding #5: sweepRetention MUST unlock locked responses in the Forms repository BEFORE deleting from Base
  // so expired PII is actually purged from the Univer Base smart table (zero orphaned rows)!
  const expiredQuizForm = await ok<FormDefinition>("forms.form.create", {
    title: "Retention Sweep Locked Quiz",
    sections: [{ id: "s1", title: "Quiz", order: 0, nextAction: { kind: "submit" } }],
    questions: [{
      id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Secret PII", required: true,
      quiz: { points: 5, manualGrading: true },
    }],
    quizConfig: { enabled: true, releaseMode: "after_review", lockRecordsOnGrade: true },
    publishing: { audience: { kind: "organization" }, collectIdentity: "verified" },
  }, ada);
  await ok("forms.form.publish", { id: expiredQuizForm.id, audience: { kind: "organization" } }, ada);
  const expSub = await ok<{ response: FormResponseView }>("forms.response.submit", {
    formId: expiredQuizForm.id,
    answers: { q1: "Expired PII payload" },
  }, bob);
  await ok("forms.quiz.grade", { responseId: expSub.response.id, grades: { q1: { points: 5 } }, releaseNow: true }, ada);
  assert.equal(await reviewedDelete("forms.form", expiredQuizForm.id), false);
  assert.equal(await reviewedDelete("forms.response", expSub.response.id), false);
  // Confirm locked form cannot be deleted while it has locked responses!
  assert.equal((await capability("forms.form.delete", { id: expiredQuizForm.id }, ada)).status, 403);
  const baseBeforeSweep = await ok<{ records: { id: string }[] }>("office.base.read", { id: expiredQuizForm.baseFileId, table: expiredQuizForm.tableId }, ada);
  assert.ok(baseBeforeSweep.records.some((r) => r.id === expSub.response.baseRecordId), "locked response exists in Base before sweep");

  assert.ok(sweepFormsRetention, "FORMS_RETENTION_SWEEP must be provided by forms module");
  const swept = await sweepFormsRetention!("default", Date.now() + 400 * 86_400_000);
  assert.ok(swept.purged >= 1, `expected locked expired response to be purged, got ${JSON.stringify(swept)}`);
  const baseAfterSweep = await ok<{ records: { id: string }[] }>("office.base.read", { id: expiredQuizForm.baseFileId, table: expiredQuizForm.tableId }, ada);
  assert.equal(
    baseAfterSweep.records.some((r) => r.id === expSub.response.baseRecordId),
    false,
    "expired locked response PII MUST be removed from the Univer Base smart table during sweepRetention",
  );
  const respListAfterSweep = await ok<{ responses: { id: string }[] }>("forms.response.list", { formId: expiredQuizForm.id }, ada);
  assert.equal(respListAfterSweep.responses.some((r) => r.id === expSub.response.id), false, "purged response removed from Forms DB");
});
