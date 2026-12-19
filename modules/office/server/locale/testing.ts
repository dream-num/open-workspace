import assert from "node:assert/strict";
import { test } from "node:test";
import type { AiCellProvenanceRecord, DocumentLocaleRecord, DocumentReviewRecord, ExportRecord, OfficeRepository, OrgTemplateRecord, SpokenDocumentRecord, WorktreeRecord } from "./repository.ts";

/* What every store of the Office module keeps, run against each: memory here, both databases in platform/database. */

const settings = (file: string, change: Partial<DocumentLocaleRecord> = {}): DocumentLocaleRecord => ({
  workspace: "default", file, contentLanguage: "de-DE", calculationLocale: "de-DE", calculationTimeZone: "Europe/Berlin", origin: "owner", version: 1,
  createdAt: 100, createdBy: "ada", updatedAt: 100, updatedBy: "ada", ...change,
});
const exported = (id: string, change: Partial<ExportRecord> = {}): ExportRecord => ({
  workspace: "default", id, task: id, source: "book", kind: "sheet", format: "xlsx", revision: 3, file: null,
  uiLocale: "zh-CN", formatLocale: "de-DE", timeZone: "Asia/Tokyo", contentLanguage: "de-DE", calculationLocale: "de-DE", calculationTimeZone: "Europe/Berlin",
  dateSystem: "1904", template: null, converter: { name: "@univerjs-pro/exchange-node", version: "1.6.0" }, fonts: { provider: "none", sets: [] },
  exportedBy: { id: "ada", name: "Ada" }, askedAt: "2026-11-24T08:00:00.000Z", ...change,
});

export function officeRepositoryContract(name: string, make: () => OfficeRepository | Promise<OfficeRepository>) {
  test(`${name}: a document's locale is fixed once, by whoever comes first, and changes only from the version read`, async () => {
    const store = await make();
    assert.equal(await store.locale("default", "book"), undefined);
    const imported = { choices: { encoding: "utf-8", delimiter: ";", quote: "\"", decimalSeparator: ",", thousandsSeparator: ".", dateOrder: "DMY", leadingZeros: "text", header: true },
      sources: { dateOrder: "given" }, columns: [], rowCount: 2, formatLocale: "de-DE", importedAt: 100, importedBy: "ada" } as const;
    assert.deepEqual(await store.fixLocale(settings("book", { imported: structuredClone(imported) as never })), settings("book", { imported: structuredClone(imported) as never }));
    // A second reader with another context finds the first one's settings.
    assert.equal((await store.fixLocale(settings("book", { contentLanguage: "ja-JP", origin: "caller" }))).contentLanguage, "de-DE");
    assert.equal(await store.updateLocale(settings("book", { contentLanguage: "fr-FR", version: 2 }), 2), false);
    assert.equal(await store.updateLocale(settings("book", { contentLanguage: "fr-FR", version: 2, updatedBy: "grace", updatedAt: 200 }), 1), true);
    const kept = await store.locale("default", "book");
    assert.deepEqual([kept?.contentLanguage, kept?.version, kept?.updatedBy, kept?.imported?.choices.dateOrder], ["fr-FR", 2, "grace", "DMY"]);
    assert.equal(await store.locale("other", "book"), undefined);
  });

  test(`${name}: an export's context is kept once per task and found by the file it made`, async () => {
    const store = await make();
    assert.deepEqual(await store.fixExport(exported("task-1")), exported("task-1"));
    // A retried task reads what its first run fixed.
    assert.equal((await store.fixExport(exported("task-1", { revision: 9, uiLocale: "en-US" }))).revision, 3);
    assert.equal(await store.exportOf("default", "made"), undefined);
    await store.exported("default", "task-1", "made");
    assert.deepEqual(await store.exportOf("default", "made"), exported("task-1", { file: "made" }));
    assert.deepEqual(await store.export("default", "task-1"), exported("task-1", { file: "made" }));
    assert.equal(await store.export("other", "task-1"), undefined);
  });

  test(`${name}: a document's review setting changes only from the version read`, async () => {
    const store = await make();
    assert.equal(await store.review("default", "quote"), undefined);
    const on: DocumentReviewRecord = { workspace: "default", file: "quote", enabled: true, reviewers: ["grace"], version: 1, updatedAt: 100, updatedBy: "ada" };
    assert.equal(await store.saveReview(on, 1), false, "nothing is kept at version 1 yet");
    assert.equal(await store.saveReview(on, 0), true);
    assert.equal(await store.saveReview({ ...on, reviewers: [] }, 0), false, "a second first writer finds the first one's");
    assert.deepEqual(await store.review("default", "quote"), on);
    const off: DocumentReviewRecord = { ...on, enabled: false, version: 2, disabledAt: 200, updatedAt: 200, updatedBy: "grace" };
    assert.equal(await store.saveReview(off, 2), false);
    assert.equal(await store.saveReview(off, 1), true);
    assert.deepEqual(await store.review("default", "quote"), off);
    assert.equal(await store.review("other", "quote"), undefined);
  });

  test(`${name}: a worktree is found by its document, its author and its task, and moves only from the states named`, async () => {
    const store = await make();
    const agent = { id: "ada", name: "Ada", kind: "person" as const, app: { client: "quotes", name: "Quotes" } };
    const worktree = (id: string, change: Partial<WorktreeRecord> = {}): WorktreeRecord => ({
      workspace: "default", id, file: "quote", state: "written", author: "person:ada|app:quotes", scope: "", baseRevision: 4,
      written: { by: agent, at: 100 }, updatedAt: 100, ...change,
    });
    await store.addWorktree(worktree("w1"));
    await store.addWorktree(worktree("w2", { scope: "task-7", task: "task-7", written: { by: agent, at: 200 }, updatedAt: 200 }));
    await store.addWorktree(worktree("w3", { file: "plan", written: { by: agent, at: 300 }, updatedAt: 300 }));
    assert.deepEqual(await store.worktree("default", "w2"), worktree("w2", { scope: "task-7", task: "task-7", written: { by: agent, at: 200 }, updatedAt: 200 }));
    assert.deepEqual((await store.worktrees("default", "quote")).map((entry) => entry.id), ["w2", "w1"], "the newest first, of this document only");
    assert.equal((await store.openWorktree("default", "quote", "person:ada|app:quotes", ""))?.id, "w1");
    assert.equal((await store.openWorktree("default", "quote", "person:ada|app:quotes", "task-7"))?.id, "w2");
    assert.equal(await store.openWorktree("default", "quote", "service:invoices", ""), undefined);

    const submitted = worktree("w1", { state: "submitted", submitted: { by: agent, at: 400 }, updatedAt: 400 });
    assert.equal(await store.moveWorktree(submitted, ["submitted"]), false, "it is still written");
    assert.equal(await store.moveWorktree(submitted, ["written"]), true);
    assert.equal(await store.openWorktree("default", "quote", "person:ada|app:quotes", ""), undefined, "a submitted worktree takes no more changes");
    const grace = { id: "grace", name: "Grace", kind: "person" as const };
    const merged = { ...submitted, state: "merged" as const, reviewed: { by: grace, at: 500, decision: "approved" as const }, merged: { by: grace, at: 500, revision: 9 }, updatedAt: 500 };
    assert.equal(await store.moveWorktree(merged, ["written", "submitted"]), true);
    assert.deepEqual(await store.worktree("default", "w1"), merged);
    assert.equal(await store.moveWorktree({ ...merged, state: "discarded" }, ["written", "submitted"]), false, "what is merged stays merged");
    assert.equal(await store.worktree("other", "w1"), undefined);
  });

  test(`${name}: a spoken document record is idempotent by id and returns the latest audio for a source document`, async () => {
    const store = await make();
    assert.equal(await store.latestSpokenDocument("default", "doc-1"), undefined);
    const first: SpokenDocumentRecord = {
      workspace: "default", id: "sp-1", source: "doc-1", file: "audio-1", sourceRevision: 2, mediaType: "audio/wav",
      sections: [{ index: 1, heading: "Intro", characters: 42 }], task: "task-1", createdAt: 100, createdBy: "ada",
    };
    assert.deepEqual(await store.saveSpokenDocument(first), first);
    // Saving the same id again keeps the first record.
    assert.deepEqual(await store.saveSpokenDocument({ ...first, file: "audio-dup", sourceRevision: 9 }), first);
    const second: SpokenDocumentRecord = {
      workspace: "default", id: "sp-2", source: "doc-1", file: "audio-2", sourceRevision: 5, mediaType: "audio/mpeg",
      sections: [{ index: 1, heading: "Intro", characters: 42 }, { index: 2, heading: "Body", characters: 88 }],
      createdAt: 200, createdBy: "ada",
    };
    assert.deepEqual(await store.saveSpokenDocument(second), second);
    assert.deepEqual(await store.latestSpokenDocument("default", "doc-1"), second);
    assert.deepEqual(await store.spokenDocument("default", "sp-1"), first);
    assert.equal(await store.latestSpokenDocument("other", "doc-1"), undefined);
    assert.equal(await store.spokenDocument("other", "sp-1"), undefined);
  });

  test(`${name}: AI cell provenance records are idempotent by id and listed newest first per file`, async () => {
    const store = await make();
    assert.deepEqual(await store.listAiProvenance("default", "sheet-1"), []);
    const first: AiCellProvenanceRecord = {
      workspace: "default", id: "prov-1", file: "sheet-1", sheet: "Sheet1", targetRange: "C2", capability: "office.sheet.ai.cell",
      sourceRevision: 1, resultRevision: 2,
      cells: [{ cell: "C2", prompt: "Summarize", contextRange: "A2:B2", value: "Summary" }],
      createdAt: 100, createdBy: "ada",
    };
    assert.deepEqual(await store.saveAiProvenance(first), first);
    assert.deepEqual(await store.saveAiProvenance({ ...first, targetRange: "D2" }), first);
    const second: AiCellProvenanceRecord = {
      ...first, id: "prov-2", targetRange: "C2:C3", sourceRevision: 2, resultRevision: 3, createdAt: 200,
    };
    assert.deepEqual(await store.saveAiProvenance(second), second);
    assert.deepEqual((await store.listAiProvenance("default", "sheet-1")).map((entry) => entry.id), ["prov-2", "prov-1"]);
    assert.deepEqual(await store.listAiProvenance("other", "sheet-1"), []);
  });

  test(`${name}: a built-in is removed and restored independently for each audience`, async () => {
    const store = await make();
    const global = { id: "growth", kind: "site", scope: "deployment" } as const;
    const team = { ...global, scope: "department", departmentId: "engineering" } as const;
    assert.equal(await store.setStarterHidden("default", global, true), true);
    assert.equal(await store.setStarterHidden("other", global, true), false);
    assert.equal(await store.setStarterHidden("default", team, true), true);
    assert.deepEqual(await store.hiddenStarters("other"), [global]);
    assert.equal(await store.setStarterHidden("other", team, false), false);
    assert.equal(await store.setStarterHidden("other", global, false), true);
    assert.deepEqual(await store.hiddenStarters("default"), [team]);
    assert.equal(await store.setStarterHidden("default", team, false), true);
    assert.deepEqual(await store.hiddenStarters("default"), []);
  });

  test(`${name}: deployment templates are opt-in, versioned and independent of department templates`, async () => {
    const store = await make();
    const common = { workspace: "default", kind: "doc", position: 1, archived: false, version: 1 } as const;
    const publicType = { ...common, id: "t1", name: "Briefs", scope: "deployment" } as const;
    const privateType = { ...common, id: "t2", name: "Briefs", scope: "department", departmentId: "sales" } as const;
    await store.createTemplateType(publicType);
    await store.createTemplateType(privateType);
    assert.deepEqual(await store.templateTypes("other"), [publicType]);
    const renamed = { ...publicType, version: 2, name: "Memos", position: 3 };
    assert.equal(await store.updateTemplateType(renamed, 1), true);
    assert.equal(await store.updateTemplateType({ ...renamed, archived: true }, 1), false);
    assert.deepEqual(await store.templateTypes("other"), [renamed]);
    const shared: OrgTemplateRecord = {
      workspace: "default", id: "brief", typeId: publicType.id, kind: "doc", title: "Brief", description: "", category: "Briefs",
      snapshot: { id: "a" }, preview: "Draft", status: "published", version: 1, createdAt: 10, createdBy: "a", updatedAt: 10, updatedBy: "a",
    };
    await store.createOrgTemplate(shared);
    await store.createOrgTemplate({ ...shared, id: "private", typeId: privateType.id });
    assert.equal(await store.orgTemplate("other", "brief"), undefined);
    assert.equal(await store.orgTemplate("other", "private", true), undefined);
    assert.deepEqual(await store.orgTemplate("other", "brief", true), shared);
    const summaries = await store.orgTemplates("other", { includeDeployment: true });
    assert.deepEqual(summaries.map(item => item.id), ["brief"]);
    assert.equal("snapshot" in summaries[0], false);
    const replaced = { ...shared, sourceFileId: "b", snapshot: { id: "b" }, preview: "Ready", version: 2 };
    assert.equal(await store.updateOrgTemplate(replaced, 1), true);
    assert.deepEqual(await store.orgTemplate("other", "brief", true), replaced);
    assert.equal(await store.deleteOrgTemplate("default", "brief", 1), false);
    assert.equal(await store.deleteOrgTemplate("default", "brief", 2), true);
  });

  test(`${name}: organization templates are isolated, versioned, filterable by kind and deletable (BP30)`, async () => {
    const store = await make();
    const record: OrgTemplateRecord = {
      workspace: "default", id: "tpl-1", kind: "doc", title: "Quarterly Memo", description: "Standard memo",
      category: "Finance", sourceFileId: "file-1", snapshot: { id: "file-1", title: "Quarterly Memo" },
      preview: "Quarterly Memo", status: "published", version: 1, createdAt: 100, createdBy: "ada", updatedAt: 100, updatedBy: "ada",
    };
    await store.createOrgTemplate(record);
    assert.deepEqual(await store.orgTemplate("default", "tpl-1"), record);
    assert.equal(await store.orgTemplate("other", "tpl-1"), undefined);
    const { snapshot: _snapshot, ...listed } = record;
    assert.deepEqual(await store.orgTemplates("default", { kind: "doc" }), [listed], "a list reads no template's content");
    assert.equal((await store.orgTemplates("default", { kind: "sheet" })).length, 0);
    assert.equal(await store.updateOrgTemplate({ ...record, title: "Updated Memo", status: "archived", version: 2, updatedAt: 200 }, 99), false);
    assert.equal(await store.updateOrgTemplate({ ...record, title: "Updated Memo", status: "archived", version: 2, updatedAt: 200 }, 1), true);
    assert.equal((await store.orgTemplates("default")).length, 0);
    assert.equal((await store.orgTemplates("default", { includeArchived: true })).length, 1);
    assert.equal(await store.deleteOrgTemplate("default", "tpl-1", 2), true);
    assert.equal(await store.deleteOrgTemplate("default", "tpl-1", 2), false);
  });
}
