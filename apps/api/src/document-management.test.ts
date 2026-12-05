import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

/*
 * BP30 Document management (DOCM-001 to DOCM-004; DOCM-AT-01 to DOCM-AT-04):
 * - Administrator control over document creation (organization & group narrowing)
 * - Organization-defined classification labels and typed fields on Drive files
 * - Default branded documents and themes (Docs, Sheets, Slides + org Brand inheritance)
 * - Organization template gallery (publish, list, update, archive, delete, use)
 * Tested over HTTP and MCP on SQLite and PostgreSQL.
 */

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP30 document management end-to-end over HTTP and MCP (DOCM-001 to DOCM-004)`, async (t) => {
    const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
    const { capability, mcp, person, organization, app, server } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,files,drive,exchange,office",
      WORKSPACE_DATABASE: engine,
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
    });
    if (postgres) t.after(() => postgres.stop());

    await organization("other", "Other Org");
    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");
    const linus = await person("linus", "member");
    const noor = await person("noor", "admin", "other");

    // Enable MCP administration for testing admin capabilities over MCP too.
    const allSettings = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const versionOf = (key: string) => allSettings.find((entry) => entry.key === key)?.own?.version ?? 0;
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: versionOf("workspace.mcpAdministration") }, ada)).status, 200);

    const adminApp = await app("Ada Admin MCP", ada, "read write administer");
    const memberApp = await app("Grace MCP", grace, "read write");
    const tool = async (name: string, args: object, headers: Record<string, string>) => {
      const response = await mcp("tools/call", { name, arguments: args }, headers);
      return response.body.result as { isError?: boolean; content: { text: string }[] };
    };
    const outboxTypes = async () => {
      const res = await capability("admin.event.list", { limit: 200 }, ada);
      assert.equal(res.status, 200);
      const events = (Array.isArray(res.body) ? res.body : res.body.events ?? []) as { type: string }[];
      return events.map((row) => row.type);
    };

    /* ============================================================================
     * DOCM-001: Administrator control over document creation (org + group)
     * ============================================================================ */
    const defaultPolicy = await capability("drive.policy.creation.get", {}, grace);
    assert.equal(defaultPolicy.status, 200);
    assert.equal(defaultPolicy.body.allowFileCreation, true);
    assert.ok(defaultPolicy.body.allowedKinds.includes("doc"));
    assert.ok(defaultPolicy.body.allowedKinds.includes("sheet"));

    // Grace creates a doc and uploads a file while creation is enabled; they stay readable after restriction.
    const existingDoc = await capability("office.document.create", { kind: "doc", name: "Existing Handbook", text: "Always readable." }, grace);
    assert.equal(existingDoc.status, 200, JSON.stringify(existingDoc.body));
    const existingId = existingDoc.body.id as string;

    const uploadBytes = Buffer.from("sample uploaded bytes");
    const startedUpload = await capability("drive.upload.start", {
      name: "import-source.xlsx",
      size: uploadBytes.length,
      sha256: createHash("sha256").update(uploadBytes).digest("hex"),
    }, grace);
    assert.equal(startedUpload.status, 200, JSON.stringify(startedUpload.body));
    const finishedUpload = await server.app.inject({
      method: "PATCH",
      url: startedUpload.body.url as string,
      headers: {
        host: "127.0.0.1:4999",
        ...grace,
        "upload-offset": "0",
        "content-type": "application/offset+octet-stream",
        "content-length": String(uploadBytes.length),
      },
      payload: uploadBytes,
    });
    assert.equal(finishedUpload.statusCode, 200, finishedUpload.body);
    const uploadedFileId = (JSON.parse(finishedUpload.body) as { id: string }).id;

    // Narrow organization allowed kinds to ["sheet", "folder"] only.
    assert.equal((await capability("admin.setting.change", {
      key: "files.allowedCreationKinds",
      value: ["sheet", "folder"],
      expectedVersion: versionOf("files.allowedCreationKinds"),
    }, ada)).status, 200);

    // Policy query over MCP reflects the narrowed kinds and explicit refusal reasons.
    const mcpPolicy = JSON.parse((await tool("drive_policy_creation_get", {}, memberApp.headers)).content[0].text);
    assert.equal(mcpPolicy.allowFileCreation, true);
    assert.deepEqual(mcpPolicy.allowedKinds, ["sheet", "folder"]);
    assert.match(mcpPolicy.disabledKinds.doc, /turned off creating new Docs/i);
    assert.match(mcpPolicy.disabledKinds.upload, /turned off creating new File upload/i);

    // Allowed kinds succeed; disallowed kinds are refused across office.document.create, POST /files, and drive.upload.start.
    const allowedSheet = await capability("office.document.create", { kind: "sheet", name: "Allowed Budget", rows: [["Item", "Cost"], ["Tea", 10]] }, grace);
    assert.equal(allowedSheet.status, 200, JSON.stringify(allowedSheet.body));
    const refusedDoc = await capability("office.document.create", { kind: "doc", name: "Blocked Doc" }, grace);
    assert.equal(refusedDoc.status, 403);
    assert.match(refusedDoc.body.message, /turned off creating new Docs/i);

    const refusedMcpDoc = await tool("office_document_create", { kind: "doc", name: "Blocked MCP Doc" }, memberApp.headers);
    assert.equal(refusedMcpDoc.isError, true);
    assert.match(refusedMcpDoc.content[0].text, /turned off creating new Docs/i);

    const refusedUpload = await capability("drive.upload.start", {
      name: "report.txt", size: 5, sha256: createHash("sha256").update("hello").digest("hex"),
    }, grace);
    assert.equal(refusedUpload.status, 403);
    assert.match(refusedUpload.body.message, /turned off creating new File upload/i);

    const refusedRoute = await server.app.inject({
      method: "POST", url: "/workspace-api/files",
      headers: { host: "127.0.0.1:4999", ...grace },
      payload: { kind: "slide", name: "Blocked Slide", parentId: null },
    });
    assert.equal(refusedRoute.statusCode, 403);

    // File conversion checks the target kind: disallowed "doc" is refused, allowed "sheet" succeeds.
    const refusedConversion = await server.app.inject({
      method: "POST", url: `/workspace-api/files/${uploadedFileId}/conversion`,
      headers: { host: "127.0.0.1:4999", ...grace },
      payload: { kind: "doc" },
    });
    assert.equal(refusedConversion.statusCode, 403, refusedConversion.body);
    assert.match(refusedConversion.body, /turned off creating new Docs/i);
    const allowedConversion = await server.app.inject({
      method: "POST", url: `/workspace-api/files/${uploadedFileId}/conversion`,
      headers: { host: "127.0.0.1:4999", ...grace },
      payload: { kind: "sheet" },
    });
    assert.equal(allowedConversion.statusCode, 201, allowedConversion.body);

    // PATCH changing kind to a disallowed kind is refused, while renaming an allowed file still works.
    const refusedKindPatch = await server.app.inject({
      method: "PATCH", url: `/workspace-api/files/${allowedSheet.body.id as string}`,
      headers: { host: "127.0.0.1:4999", ...grace },
      payload: { kind: "doc" },
    });
    assert.equal(refusedKindPatch.statusCode, 403, refusedKindPatch.body);
    assert.match(refusedKindPatch.body, /turned off creating new Docs/i);
    const allowedRenamePatch = await server.app.inject({
      method: "PATCH", url: `/workspace-api/files/${allowedSheet.body.id as string}`,
      headers: { host: "127.0.0.1:4999", ...grace },
      payload: { name: "Allowed Budget Renamed" },
    });
    assert.equal(allowedRenamePatch.statusCode, 200, allowedRenamePatch.body);

    // Existing file stays readable.
    assert.equal((await capability("office.doc.read", { id: existingId }, grace)).status, 200);

    // Group-level restriction: put Linus in "Contractors" group with files.allowFileCreation = false.
    const groupRes = await capability("organization.group.save", { name: "Contractors", description: "External contractors" }, ada);
    assert.equal(groupRes.status, 200, JSON.stringify(groupRes.body));
    const groupId = groupRes.body.id as string;
    const membersList = (await capability("organization.member.list", {}, ada)).body as { userId: string; name: string }[];
    const linusId = membersList.find((m) => m.name.toLowerCase().includes("linus"))!.userId;
    assert.equal((await capability("organization.group.add", { id: groupId, kind: "user", member: linusId }, ada)).status, 200);
    assert.equal((await capability("admin.setting.change", {
      groupId, key: "files.allowFileCreation", value: false, expectedVersion: 0,
    }, ada)).status, 200);

    // Linus is refused even for sheets & folders; Grace can still create sheets & folders!
    assert.equal((await capability("drive.folder.create", { name: "Linus Folder" }, linus)).status, 403);
    assert.equal((await capability("drive.folder.create", { name: "Grace Folder" }, grace)).status, 200);

    // Restore org allowedCreationKinds to full list for subsequent tests.
    assert.equal((await capability("admin.setting.change", {
      key: "files.allowedCreationKinds",
      value: ["doc", "smartdoc", "sheet", "slide", "base", "board", "pdf", "folder", "upload"],
      expectedVersion: 1,
    }, ada)).status, 200);

    /* ============================================================================
     * DOCM-002: Organization-defined classification labels and typed fields
     * ============================================================================ */
    // Non-admin cannot create label definitions.
    assert.equal((await capability("drive.label.definition.create", { name: "Unauthorized" }, grace)).status, 403);

    // Admin creates a label with all 5 typed fields via HTTP.
    const createdLabel = await capability("drive.label.definition.create", {
      name: "Confidentiality",
      description: "Data sensitivity classification",
      color: "red",
      fields: [
        { id: "tier", name: "Tier", type: "selection", required: true, options: [{ id: "public", label: "Public", color: "green" }, { id: "restricted", label: "Restricted", color: "red" }] },
        { id: "owner_note", name: "Owner note", type: "text" },
        { id: "retention_years", name: "Retention years", type: "integer" },
        { id: "review_date", name: "Review date", type: "date" },
        { id: "external_ok", name: "External OK", type: "boolean" },
      ],
    }, ada);
    assert.equal(createdLabel.status, 200, JSON.stringify(createdLabel.body));
    const labelId = createdLabel.body.id as string;
    assert.equal(createdLabel.body.version, 1);

    // Duplicate active name refused.
    assert.equal((await capability("drive.label.definition.create", { name: "confidentiality" }, ada)).status, 409);

    // Update label with optimistic concurrency check over MCP.
    assert.equal((await capability("drive.label.definition.update", { id: labelId, expectedVersion: 99, description: "Stale" }, ada)).status, 409);
    const updatedMcp = await tool("drive_label_definition_update", { id: labelId, expectedVersion: 1, description: "Corporate data sensitivity" }, adminApp.headers);
    assert.equal(updatedMcp.isError, undefined, updatedMcp.content[0].text);
    const updatedLabel = JSON.parse(updatedMcp.content[0].text);
    assert.equal(updatedLabel.version, 2);

    // Share Grace's existing doc with Linus as viewer only.
    assert.equal((await capability("drive.access.grant", { id: existingId, subject: { kind: "user", id: linusId }, role: "viewer" }, grace)).status, 200);

    // Validation checks on drive.file.label.set: missing required field, bad option, bad integer, bad date, bad boolean.
    assert.equal((await capability("drive.file.label.set", { id: existingId, labelId, values: {} }, grace)).status, 400);
    assert.equal((await capability("drive.file.label.set", { id: existingId, labelId, values: { tier: "unknown" } }, grace)).status, 400);
    assert.equal((await capability("drive.file.label.set", { id: existingId, labelId, values: { tier: "restricted", retention_years: 3.5 } }, grace)).status, 400);
    assert.equal((await capability("drive.file.label.set", { id: existingId, labelId, values: { tier: "restricted", review_date: "2026-02-31" } }, grace)).status, 400);
    assert.equal((await capability("drive.file.label.set", { id: existingId, labelId, values: { tier: "restricted", external_ok: "yes" } }, grace)).status, 400);

    // Viewer (Linus) cannot attach labels, while owner/editor (Grace) can over MCP.
    assert.equal((await capability("drive.file.label.set", { id: existingId, labelId, values: { tier: "restricted" } }, linus)).status, 403);
    const attachedMcp = await tool("drive_file_label_set", {
      id: existingId,
      labelId,
      values: { tier: "restricted", owner_note: "Board only", retention_years: 7, review_date: "2027-01-15", external_ok: false },
    }, memberApp.headers);
    assert.equal(attachedMcp.isError, undefined, attachedMcp.content[0].text);
    const attached = JSON.parse(attachedMcp.content[0].text);
    assert.equal(attached.labelName, "Confidentiality");
    assert.equal(attached.values.tier, "restricted");
    assert.equal(attached.values.retention_years, 7);

    // Viewer can read attached labels.
    const viewerLabels = await capability("drive.file.label.list", { id: existingId }, linus);
    assert.equal(viewerLabels.status, 200);
    assert.equal(viewerLabels.body.length, 1);
    assert.equal(viewerLabels.body[0].values.review_date, "2027-01-15");

    // Other organization sees neither definitions nor labels.
    assert.deepEqual((await capability("drive.label.definition.list", {}, noor)).body, []);

    // Filter drive.file.list and drive.file.search by labelId and labelField.
    const filteredList = await capability("drive.file.list", { labelId, labelField: { fieldId: "tier", value: "restricted" } }, grace);
    assert.equal(filteredList.status, 200);
    assert.deepEqual(filteredList.body.map((f: { id: string }) => f.id), [existingId]);

    const filteredEmpty = await capability("drive.file.list", { labelId, labelField: { fieldId: "tier", value: "public" } }, grace);
    assert.deepEqual(filteredEmpty.body, []);

    const filteredSearch = await capability("drive.file.search", { labelId, labelField: { fieldId: "retention_years", value: 7 } }, grace);
    assert.equal(filteredSearch.status, 200);
    assert.deepEqual(filteredSearch.body.files.map((f: { id: string }) => f.id), [existingId]);

    // Filtering by labelField without labelId is rejected, and inherited prototype keys never match.
    assert.equal((await capability("drive.file.list", { labelField: { fieldId: "tier", value: "restricted" } }, grace)).status, 400);
    assert.equal((await capability("drive.file.search", { labelField: { fieldId: "tier", value: "restricted" } }, grace)).status, 400);
    assert.deepEqual((await capability("drive.file.list", { labelId, labelField: { fieldId: "toString", value: "x" } }, grace)).body, []);

    // Archive label -> cannot attach to another file, but existing attachment remains readable and removable.
    assert.equal((await capability("drive.label.definition.archive", { id: labelId, expectedVersion: 2 }, ada)).status, 200);
    assert.equal((await capability("drive.file.label.set", { id: allowedSheet.body.id, labelId, values: { tier: "public" } }, grace)).status, 400);
    assert.equal((await capability("drive.file.label.list", { id: existingId }, grace)).body.length, 1);
    const removed = await capability("drive.file.label.remove", { id: existingId, labelId }, grace);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, true);

    /* ============================================================================
     * DOCM-003: Default branded documents and themes
     * ============================================================================ */
    // Non-admin refused.
    assert.equal((await capability("office.branding.defaults.set", { enabled: true }, grace)).status, 403);

    // Configure organization Brand (U4) and verify inheritance when office.branding.* is set to "inherit".
    assert.equal((await capability("admin.brand.update", {
      changes: {
        name: { value: "Acme Holdings", expectedVersion: 0 },
        color: { value: "#0b5c4a", expectedVersion: 0 },
        font: { value: "serif", expectedVersion: 0 },
      },
    }, ada)).status, 200);

    const inheritedBranding = await capability("office.branding.defaults.set", {
      enabled: true, useOrgBrand: true, fontFamily: "inherit", accentColor: "inherit", headerText: "inherit", slideTheme: "tinted", sheetHeaderStyle: true,
    }, ada);
    assert.equal(inheritedBranding.status, 200, JSON.stringify(inheritedBranding.body));
    assert.equal(inheritedBranding.body.effective.fontFamily, "Georgia");
    assert.equal(inheritedBranding.body.effective.accentColor, "#0b5c4a");
    assert.equal(inheritedBranding.body.effective.headerText, "Acme Holdings");
    assert.equal(inheritedBranding.body.effective.slideTheme, "tinted");

    // Read branding defaults over MCP as a regular member.
    const mcpBranding = JSON.parse((await tool("office_branding_defaults_get", {}, memberApp.headers)).content[0].text);
    assert.equal(mcpBranding.effective.headerText, "Acme Holdings");

    const readSnap = async (id: string, who: Record<string, string>) => {
      const raw = (await capability("drive.file.read", { id }, who)).body;
      const once = typeof raw === "string" ? JSON.parse(raw) : raw;
      return typeof once === "string" ? JSON.parse(once) : once;
    };

    // Creating a new Doc, Sheet, and Slide applies branded defaults automatically in their snapshots.
    const brandedDoc = await capability("office.document.create", { kind: "doc", name: "Branded Policy" }, grace);
    assert.equal(brandedDoc.status, 200, JSON.stringify(brandedDoc.body));
    const docSnap = await readSnap(brandedDoc.body.id, grace);
    assert.equal(docSnap.documentStyle.textStyle.ff, "Georgia");
    assert.equal(docSnap.documentStyle.defaultHeaderId, "brand-header");
    assert.match(docSnap.headers["brand-header"].body.dataStream, /Acme Holdings/);
    assert.equal(docSnap.customProperties.brandAccentColor.value, "#0b5c4a");

    const brandedSheet = await capability("office.document.create", { kind: "sheet", name: "Branded Forecast", rows: [["Quarter", "Revenue"], ["Q1", 100]] }, grace);
    assert.equal(brandedSheet.status, 200, JSON.stringify(brandedSheet.body));
    const sheetSnap = await readSnap(brandedSheet.body.id, grace);
    assert.equal(sheetSnap.defaultStyle.ff, "Georgia");
    const firstSheetId = sheetSnap.sheetOrder[0];
    assert.equal(sheetSnap.sheets[firstSheetId].tabColor, "#0b5c4a");
    assert.equal(sheetSnap.sheets[firstSheetId].cellData[0][0].s, "brand-header");
    assert.equal(sheetSnap.styles["brand-header"].bg.rgb, "#0b5c4a");

    const brandedSlide = await capability("office.document.create", { kind: "slide", name: "Branded Deck" }, grace);
    assert.equal(brandedSlide.status, 200, JSON.stringify(brandedSlide.body));
    const slideSnap = await readSnap(brandedSlide.body.id, grace);
    assert.equal(slideSnap.theme.colorScheme.acc1, "#0b5c4a");
    assert.equal(slideSnap.theme.fontScheme.heading, "Georgia");
    const firstSlideId = slideSnap.slideOrder[0];
    assert.equal(slideSnap.slides[firstSlideId].background.type, "solid");
    assert.notEqual(slideSnap.slides[firstSlideId].background.color, "#ffffff");
    assert.equal(slideSnap.slides[firstSlideId].headerFooter.header.text, "Acme Holdings");

    // Control characters & CR/LF in headerText are sanitized so Univer Docs dataStream stays single-paragraph; "" coerces to "none".
    const sanitizedHeader = await capability("office.branding.defaults.set", { headerText: "Acme\r\nLine2\u0000Corp" }, ada);
    assert.equal(sanitizedHeader.status, 200, JSON.stringify(sanitizedHeader.body));
    assert.equal(sanitizedHeader.body.effective.headerText, "Acme Line2 Corp");
    const sanitizedDoc = await capability("office.document.create", { kind: "doc", name: "Sanitized Header Doc" }, grace);
    assert.equal(sanitizedDoc.status, 200, JSON.stringify(sanitizedDoc.body));
    const sanitizedDocSnap = await readSnap(sanitizedDoc.body.id, grace);
    assert.equal(sanitizedDocSnap.headers["brand-header"].body.dataStream, "Acme Line2 Corp\r\n");
    assert.equal(sanitizedDocSnap.headers["brand-header"].body.paragraphs[0].startIndex, "Acme Line2 Corp".length);

    const clearedHeader = await capability("office.branding.defaults.set", { headerText: "" }, ada);
    assert.equal(clearedHeader.status, 200, JSON.stringify(clearedHeader.body));
    assert.equal(clearedHeader.body.headerText, "none");
    assert.equal(clearedHeader.body.effective.headerText, null);
    assert.equal((await capability("office.branding.defaults.set", { headerText: "inherit" }, ada)).status, 200);

    /* ============================================================================
     * DOCM-004: Organization template gallery
     * ============================================================================ */
    // Non-admin cannot publish.
    assert.equal((await capability("office.template.org.publish", { title: "Unauthorized", kind: "doc" }, grace)).status, 403);

    // Admin publishes a template from starter content via MCP.
    const pubMcp = await tool("office_template_org_publish", {
      title: "Quarterly Review Memo",
      category: "Executive",
      description: "Standard quarterly review memo",
      kind: "doc",
      text: "# Quarterly Review\nKey metrics and milestones.",
    }, adminApp.headers);
    assert.equal(pubMcp.isError, undefined, pubMcp.content[0].text);
    const tpl1 = JSON.parse(pubMcp.content[0].text);
    assert.equal(tpl1.kind, "doc");
    assert.equal(tpl1.status, "published");

    // Admin cannot publish from a source file they cannot read, and can publish from an existing readable Drive file.
    const unsharedSource = await capability("office.template.org.publish", {
      title: "Unreadable Source Template",
      sourceFileId: brandedSheet.body.id,
    }, ada);
    assert.equal(unsharedSource.status, 404);
    const adaSheet = await capability("office.document.create", { kind: "sheet", name: "Master Budget", rows: [["Dept", "Budget"], ["Eng", 500]] }, ada);
    assert.equal(adaSheet.status, 200);
    const pubFromSource = await capability("office.template.org.publish", {
      title: "Department Budget Template",
      category: "Finance",
      sourceFileId: adaSheet.body.id,
    }, ada);
    assert.equal(pubFromSource.status, 200, JSON.stringify(pubFromSource.body));
    assert.equal(pubFromSource.body.kind, "sheet");
    assert.equal(pubFromSource.body.sourceFileId, adaSheet.body.id);

    // Member lists templates over MCP; other org sees none.
    const memberTemplates = JSON.parse((await tool("office_template_org_list", { kind: "doc" }, memberApp.headers)).content[0].text);
    assert.equal(memberTemplates.length, 1);
    assert.equal(memberTemplates[0].id, tpl1.id);
    assert.deepEqual((await capability("office.template.org.list", {}, noor)).body, []);

    // Member instantiates template via MCP (`office.template.org.use`) and receives template content.
    const usedMcp = await tool("office_template_org_use", { id: tpl1.id, name: "Q4 Review" }, memberApp.headers);
    assert.equal(usedMcp.isError, undefined, usedMcp.content[0].text);
    const newDoc = JSON.parse(usedMcp.content[0].text);
    assert.equal(newDoc.name, "Q4 Review");
    const newDocText = (await capability("office.doc.read", { id: newDoc.id }, grace)).body;
    assert.match(newDocText, /Quarterly Review/);
    assert.match(newDocText, /Key metrics and milestones/);

    // Linus (in Contractors group with files.allowFileCreation = false) is refused when using a template!
    const refusedUse = await capability("office.template.org.use", { id: tpl1.id, name: "Blocked Copy" }, linus);
    assert.equal(refusedUse.status, 403);
    assert.match(refusedUse.body.message, /turned off creating and uploading new files/i);

    // Update/archive template -> hidden from member list and refused by office.template.org.use; then delete.
    assert.equal((await capability("office.template.org.update", { id: tpl1.id, expectedVersion: 99, title: "Stale" }, ada)).status, 409);
    const archivedTpl = await capability("office.template.org.update", { id: tpl1.id, expectedVersion: 1, status: "archived" }, ada);
    assert.equal(archivedTpl.status, 200);
    assert.deepEqual((await capability("office.template.org.list", { kind: "doc" }, grace)).body, []);
    assert.equal((await capability("office.template.org.use", { id: tpl1.id }, grace)).status, 404);
    const deletedTpl = await capability("office.template.org.delete", { id: tpl1.id }, ada);
    assert.equal(deletedTpl.status, 200);
    assert.equal(deletedTpl.body.deleted, true);

    // Verify all declared BP30 events were published.
    const emitted = await outboxTypes();
    assert.ok(emitted.includes("drive.label.definition.changed"), `missing drive.label.definition.changed in ${emitted.join(",")}`);
    assert.ok(emitted.includes("drive.file.label.changed"), `missing drive.file.label.changed in ${emitted.join(",")}`);
    assert.ok(emitted.includes("office.branding.defaults.changed"), `missing office.branding.defaults.changed in ${emitted.join(",")}`);
    assert.ok(emitted.includes("office.template.org.changed"), `missing office.template.org.changed in ${emitted.join(",")}`);
  });
}
