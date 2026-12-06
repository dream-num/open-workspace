import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultPostSubmit, defaultPublishing, defaultQuizConfig, defaultTheme } from "@open-workspace/forms-contracts";
import type { FormsRepository, StoredForm, StoredFormResponse } from "./repository.ts";

/*
 * Shared contract test suite for `FormsRepository` (runs on Memory, SQLite, and PostgreSQL).
 */

export function formsRepositoryTests(
  name: string,
  create: () => Promise<{ repo: FormsRepository; seedFiles?: (ids: { formFileId: string; baseFileId: string; sheetFileId: string; uploadFileId: string }) => Promise<void>; close?: () => Promise<void> }>,
) {
  test(`${name}: form CRUD, response dedup, rate limits, single-use challenges, uploads, and sheet sync state`, async () => {
    const env = await create();
    try {
      const { repo } = env;
      const ids = { formFileId: "f-form-1", baseFileId: "f-base-1", sheetFileId: "f-sheet-1", uploadFileId: "f-up-1" };
      await env.seedFiles?.(ids);
      const now = 1_796_520_000_000;

      const form: StoredForm = {
        id: "form-1",
        workspaceId: "default",
        fileId: ids.formFileId,
        baseFileId: ids.baseFileId,
        tableId: "tbl-1",
        tableName: "Responses",
        linkedSheetFileId: null,
        uploadFolderId: null,
        publicToken: "pub-tok-1",
        status: "published",
        title: "Customer Feedback",
        description: "Tell us what you think",
        theme: defaultTheme(),
        sections: [{ id: "s1", title: "Main", order: 0, nextAction: { kind: "submit" } }],
        questions: [{ id: "q1", sectionId: "s1", order: 0, type: "short_answer", title: "Name", required: true, baseFieldId: "fld-1" }],
        quizConfig: defaultQuizConfig(),
        publishing: defaultPublishing(),
        postSubmit: defaultPostSubmit(),
        templateId: null,
        version: 1,
        createdBy: "ada",
        createdAt: now,
        updatedAt: now,
        publishedAt: now,
        closedAt: null,
      };

      await repo.createForm(form);
      assert.equal((await repo.getForm("default", "form-1"))?.title, "Customer Feedback");
      assert.equal((await repo.getFormByFileId("default", ids.formFileId))?.id, "form-1");
      assert.equal((await repo.getFormByPublicToken("pub-tok-1"))?.id, "form-1");
      assert.equal((await repo.listForms("default")).length, 1);
      assert.equal((await repo.listFormsByBaseFile("default", ids.baseFileId)).length, 1);

      // Optimistic concurrency update
      assert.equal(await repo.updateForm({ ...form, title: "Stale", version: 2 }, 99), false);
      assert.equal(await repo.updateForm({ ...form, title: "Updated Title", version: 2, updatedAt: now + 10 }, 1), true);
      assert.equal((await repo.getForm("default", "form-1"))?.title, "Updated Title");

      // Dedup keys
      await repo.putDedupKey({ workspaceId: "default", formId: "form-1", sealedKey: "sealed-abc", createdAt: now });
      assert.equal((await repo.getDedupKey("default", "form-1"))?.sealedKey, "sealed-abc");

      // Responses + unique dedupHash enforcement (multiple NULL dedupHash allowed; duplicate non-NULL refused!)
      const r1: StoredFormResponse = {
        id: "resp-1", workspaceId: "default", formId: "form-1", baseRecordId: "rec-1",
        respondentUserId: null, dedupHash: "hmac-user-1", respondentInputEmail: null,
        scoreEarned: null, scorePossible: null, gradeStatus: "none", gradeReleasedAt: null,
        manualGrades: {}, answers: { q1: "Anon 1" }, recordLocked: false, version: 1, createdAt: now + 1, updatedAt: now + 1,
      };
      assert.equal(await repo.createResponse(r1), true);
      assert.equal(await repo.hasResponseByDedupHash("default", "form-1", "hmac-user-1"), true);
      // Duplicate dedupHash must return false!
      assert.equal(await repo.createResponse({ ...r1, id: "resp-dup", baseRecordId: "rec-dup" }), false);

      // Two responses with NULL dedupHash both succeed!
      const r2: StoredFormResponse = { ...r1, id: "resp-2", baseRecordId: "rec-2", respondentUserId: "bob", dedupHash: null, createdAt: now + 2 };
      const r3: StoredFormResponse = { ...r1, id: "resp-3", baseRecordId: "rec-3", respondentUserId: "bob", dedupHash: null, createdAt: now + 3 };
      assert.equal(await repo.createResponse(r2), true);
      assert.equal(await repo.createResponse(r3), true);
      assert.equal(await repo.countResponses("default", "form-1"), 3);
      assert.equal((await repo.listResponsesByRespondent("default", "form-1", "bob")).length, 2);

      // Lock responses & authoritative locked base record lookup
      assert.equal(await repo.markResponsesLocked("default", "form-1", ["resp-1", "resp-2"], true, now + 50), 2);
      assert.equal((await repo.getResponse("default", "resp-1"))?.recordLocked, true);
      assert.equal((await repo.getResponse("default", "resp-3"))?.recordLocked, false);
      assert.deepEqual(await repo.listLockedBaseRecordIds("default", ids.baseFileId), ["rec-1", "rec-2"]);
      assert.deepEqual(await repo.listLockedBaseRecordIds("default", ids.baseFileId, "tbl-1"), ["rec-1", "rec-2"]);
      assert.deepEqual(await repo.listLockedBaseRecordIds("default", ids.baseFileId, "other-tbl"), []);
      assert.deepEqual(await repo.listLockedBaseRecordsByTable("default", ids.baseFileId), [
        { tableId: "tbl-1", baseRecordId: "rec-1" },
        { tableId: "tbl-1", baseRecordId: "rec-2" },
      ]);

      // Rate limits
      assert.equal(await repo.incrementRateLimit("default", "form-1", "ip:abc", 1000, now), 1);
      assert.equal(await repo.incrementRateLimit("default", "form-1", "ip:abc", 1000, now + 5), 2);
      assert.equal(await repo.getRateLimitCount("default", "form-1", "ip:abc", 1000), 2);
      assert.equal(await repo.pruneRateLimits(2000), 1);

      // Single-use local challenges
      await repo.createChallenge({
        workspaceId: "default", nonce: "n-1", formId: "form-1", clientHash: "ip:abc",
        expectedAnswer: "14", expiresAt: now + 60_000, usedAt: null,
      });
      const storedCh = await repo.getChallenge("default", "n-1");
      assert.equal(storedCh?.expectedAnswer, "14");
      assert.equal(storedCh?.expiresAt, now + 60_000);
      assert.equal(await repo.consumeChallenge("default", "n-1", "form-1", "ip:abc", "99", now + 100), false);
      assert.equal(await repo.consumeChallenge("default", "n-1", "form-1", "ip:abc", "14", now + 100), true);
      // Replay must be refused!
      assert.equal(await repo.consumeChallenge("default", "n-1", "form-1", "ip:abc", "14", now + 200), false);

      // Uploads tracking
      await repo.createUpload({
        id: "up-1", workspaceId: "default", formId: "form-1", responseId: null, questionId: "q1",
        driveFileId: ids.uploadFileId, fileName: "doc.pdf", mediaType: "application/pdf",
        sizeBytes: 1024, scanStatus: "clean", uploadedBy: "bob", createdAt: now,
      });
      await repo.linkUploadsToResponse("default", "form-1", ["up-1"], "resp-2");
      assert.equal((await repo.getUpload("default", "up-1"))?.responseId, "resp-2");
      assert.equal((await repo.listUploadsForForm("default", "form-1")).length, 1);

      // Sheet sync state
      await repo.putSheetSyncState({
        workspaceId: "default", formId: "form-1", sheetFileId: ids.sheetFileId,
        lastSyncedAt: now + 100, syncedCount: 3, rowMap: { "resp-1": 2, "resp-2": 3, "resp-3": 4 },
      });
      assert.equal((await repo.getSheetSyncState("default", "form-1"))?.syncedCount, 3);

      // Delete response & form
      assert.equal(await repo.deleteResponse("default", "resp-3"), true);
      assert.equal(await repo.countResponses("default", "form-1"), 2);
      assert.equal(await repo.deleteForm("default", "form-1"), true);
      assert.equal(await repo.getForm("default", "form-1"), undefined);
    } finally {
      await env.close?.();
    }
  });
}
