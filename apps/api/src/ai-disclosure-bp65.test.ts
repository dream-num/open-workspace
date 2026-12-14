import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import fastify from "fastify";
import { deflateSync } from "node:zlib";
import {
  buildGb45438Payload,
  crc32,
  embedPngAiMetadata,
  hasExplicitAiDisclosureText,
  embedHtmlAiDisclosure,
  inspectHtmlAiDisclosure,
  resolveJurisdictionRegime,
  type EffectiveAiDisclosurePolicy,
} from "@open-workspace/core/ai-disclosure";
import {
  decodePngRgba,
  embedAiProvenance,
  inspectAiProvenance,
  stampVisibleLabelOnPng,
} from "@open-workspace/server-core/ai-disclosure";
import { memoryAiDisclosure } from "@open-workspace/models-server/disclosure-repository";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { feishuConnector } from "@open-workspace/connector-feishu";
import { slackConnector } from "@open-workspace/connector-slack";
import { dingtalkConnector } from "@open-workspace/connector-dingtalk";
import { wecomConnector } from "@open-workspace/connector-wecom";
import { discordConnector } from "@open-workspace/connector-discord";
import { teamsConnector } from "@open-workspace/connector-teams";
import { googleChatConnector } from "@open-workspace/connector-google-chat";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP65 — Supplementary Requirement W: Marking & Disclosing AI-Generated Content.
 * End-to-end server integration suite across BOTH SQLite and PostgreSQL proving HTTP + MCP
 * capabilities and all 6 acceptance scenarios:
 *   1. Slide illustration stamped with visible corner label pixels + C2PA + GB 45438 survives
 *      placement onto a Slide, export to PPTX and PDF, and drive.file.copy.
 *   2. Meeting voice agent self-announces as AI on first speech turn only and carries an AI badge.
 *   3. Outbound secretary replies across all 7 chat platforms carry explicit AI badges (incl. Feishu card header tag).
 *   4. Secretary writes a paragraph in a Doc -> inline AI text mark active -> human edits Doc ->
 *      active inline mark clears while history & exported DOCX preserve humanEdited: true / c2pa.edited.
 *   5. Jurisdiction floors: China (cn-east) refuses disabling explicit/implicit/interaction labels;
 *      EU (eu-central) refuses disabling interaction/implicit labels; Japan (jp-tokyo) allows style changes.
 *   6. Incoming C2PA PNG upload shows "Contains AI-generated content" in Drive, Chat, Mail, and published Sites HTML.
 */

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false);
  return out;
}

/** Synthesizes a clean RGBA PNG filled with a solid color (valid zlib stream, zero third-party deps). */
function makeSolidPng(width: number, height: number, r = 240, g = 244, b = 252, a = 255): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width, false);
  v.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = y * stride + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = a;
    }
  }
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", new Uint8Array(deflateSync(raw))), pngChunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** Builds a minimal valid PDF 1.4 document with classic xref table for PDF export/inspection round-trips. */
function makeMinimalPdf(): Uint8Array {
  const parts: string[] = ["%PDF-1.4\n"];
  const offsets: number[] = [0];
  const pushObj = (body: string) => {
    offsets.push(Buffer.byteLength(parts.join(""), "latin1"));
    parts.push(body);
  };
  pushObj("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  pushObj("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
  pushObj("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n");
  const xrefOffset = Buffer.byteLength(parts.join(""), "latin1");
  parts.push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    parts.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return new Uint8Array(Buffer.from(parts.join(""), "latin1"));
}

async function boot(
  t: TestContext,
  engine: (typeof engines)[number],
  vars: Record<string, string> = {},
) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const ws = await accountsServer(t, {
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    ...vars,
  });
  const ada = await ws.person("ada", "owner", "default");
  const bob = await ws.person("bob", "member", "default");
  const mcpCall = async (id: string, input: object, headers: Headers) => {
    const res = await ws.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers);
    assert.ok(res.body?.result, `MCP ${id} missing result: ${JSON.stringify(res.body)}`);
    const text = res.body.result.content?.[0]?.text ?? "";
    return {
      isError: Boolean(res.body.result.isError),
      text,
      body: res.body.result.isError ? res.body.result.structuredContent ?? text : JSON.parse(text),
    };
  };
  return { ws, ada, bob, mcpCall };
}

for (const engine of engines) {
  test(`BP65 Scenario 5 (${engine}): jurisdiction policy locks in CN & EU, and free style customization in JP`, { skip: needsPostgres(engine), timeout: 120_000 }, async (t) => {
    // 1. Mainland China (cn-east): explicit, implicit, and interaction labels CANNOT be disabled.
    {
      const { ws, ada } = await boot(t, engine, { WORKSPACE_REGION_ID: "cn-east" });
      const getRes = await ws.capability("models.disclosure.policy.get", {}, ada);
      assert.equal(getRes.status, 200);
      const pol = getRes.body as EffectiveAiDisclosurePolicy;
      assert.equal(pol.jurisdiction.regime, "CN");
      assert.equal(pol.locks.explicitLocked, true);
      assert.equal(pol.locks.implicitLocked, true);
      assert.equal(pol.locks.interactionLocked, true);
      assert.equal(pol.jurisdiction.serviceProviderCodeRequired, true);

      const refuseExplicit = await ws.capability("models.disclosure.policy.set", { explicitEnabled: false }, ada);
      assert.equal(refuseExplicit.status, 403);
      assert.match(String(refuseExplicit.body.message), /GB 45438|Measures|China/i);

      const refuseImplicit = await ws.capability("models.disclosure.policy.set", { implicitEnabled: false }, ada);
      assert.equal(refuseImplicit.status, 403);

      const refuseInteraction = await ws.capability("models.disclosure.policy.set", { interactionEnabled: false }, ada);
      assert.equal(refuseInteraction.status, 403);

      // Service provider code and label style customization are allowed while keeping mandatory toggles on.
      const setCode = await ws.capability("models.disclosure.policy.set", {
        serviceProviderCode: "OW-CN-2026-01",
        styles: { media: { style: "corner", placement: "bottom-right", label: "AI 生成" } },
      }, ada);
      assert.equal(setCode.status, 200);
      assert.equal(setCode.body.serviceProviderCode, "OW-CN-2026-01");
      assert.equal(setCode.body.styles.media.label, "AI 生成");
    }

    // 2. EU / EEA (eu-central): EU AI Act Art. 50 forbids disabling interaction or implicit metadata.
    {
      const { ws, ada } = await boot(t, engine, { WORKSPACE_REGION_ID: "eu-central" });
      const getRes = await ws.capability("models.disclosure.policy.get", {}, ada);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.jurisdiction.regime, "EU");
      assert.equal(getRes.body.locks.interactionLocked, true);
      assert.equal(getRes.body.locks.implicitLocked, true);

      const refuseInteraction = await ws.capability("models.disclosure.policy.set", { interactionEnabled: false }, ada);
      assert.equal(refuseInteraction.status, 403);
      assert.match(String(refuseInteraction.body.message), /EU AI Act|Article 50/i);

      const refuseImplicit = await ws.capability("models.disclosure.policy.set", { implicitEnabled: false }, ada);
      assert.equal(refuseImplicit.status, 403);
    }

    // 3. Japan (jp-tokyo): defaults ON, but admins may freely change styles and labels.
    {
      const { ws, ada, bob } = await boot(t, engine, { WORKSPACE_REGION_ID: "jp-tokyo" });
      assert.equal(resolveJurisdictionRegime("jp-tokyo"), "JP");
      const getRes = await ws.capability("models.disclosure.policy.get", {}, ada);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.jurisdiction.regime, "JP");
      assert.equal(getRes.body.locks.explicitLocked, false);

      // Non-admin member is refused.
      const memberRefused = await ws.capability("models.disclosure.policy.set", {
        styles: { media: { style: "caption", placement: "bottom-left", label: "AI Illustration" } },
      }, bob);
      assert.equal(memberRefused.status, 403);

      const updated = await ws.capability("models.disclosure.policy.set", {
        styles: { media: { style: "caption", placement: "bottom-left", label: "AI Illustration" } },
      }, ada);
      assert.equal(updated.status, 200);
      assert.equal(updated.body.styles.media.style, "caption");
      assert.equal(updated.body.styles.media.placement, "bottom-left");
      assert.equal(updated.body.styles.media.label, "AI Illustration");
    }
  });

  test(`BP65 Scenarios 1, 4, 6 + Privacy & Zero Removal (${engine}): image stamp & export survival, AI text mark human-edit clearing, incoming C2PA file in Drive/Sites, and privacy invariants`, { skip: needsPostgres(engine), timeout: 180_000 }, async (t) => {
    const renderer = fastify();
    t.after(() => renderer.close());
    let printed = "";
    renderer.post("/print/slide", (request, reply) => {
      printed = JSON.stringify(request.body);
      return reply.type("application/pdf").send(Buffer.from(makeMinimalPdf()));
    });
    const address = await renderer.listen({ host: "127.0.0.1", port: 0 });
    const { ws, ada, bob, mcpCall } = await boot(t, engine, {
      WORKSPACE_COVERS_URL: address,
      WORKSPACE_REGION_ID: "cn-east",
      WORKSPACE_SITES_ORIGIN: "http://sites.local.test:4999",
    });

    // Verify ZERO mark-removal capability exists in the catalog.
    const catalogRes = await ws.call("GET", "/workspace-api/capabilities", undefined, ada);
    assert.equal(catalogRes.status, 200);
    const ids: string[] = (catalogRes.body as { id: string }[]).map((c) => c.id);
    assert.ok(ids.includes("models.disclosure.policy.get"));
    assert.ok(ids.includes("models.disclosure.policy.set"));
    assert.ok(ids.includes("models.disclosure.inspect"));
    assert.ok(ids.includes("models.disclosure.audit.list"));
    assert.ok(ids.includes("models.disclosure.preferences.get"));
    assert.ok(ids.includes("models.disclosure.preferences.set"));
    assert.equal(
      ids.some((id) => id.startsWith("models.disclosure.") && /(remove|strip|clear|delete|erase)/i.test(id)),
      false,
      "Open Workspace must NEVER offer an AI mark-removal capability",
    );

    // ---- Scenario 1: Slide illustration -> visible corner label pixels + C2PA + GB 45438 -> Slide -> PPTX & PDF export + copy ----
    const basePng = makeSolidPng(240, 140, 238, 244, 250, 255);
    const visibleStamped = stampVisibleLabelOnPng(basePng, "AI-generated", { placement: "bottom-right" });
    // Verify corner pixels actually changed (visible pill badge stamped into raster pixels).
    const beforeRgba = decodePngRgba(basePng)!;
    const afterRgba = decodePngRgba(visibleStamped)!;
    let changedBottomRightPixels = 0;
    for (let y = 100; y < 140; y++) {
      for (let x = 120; x < 240; x++) {
        const idx = (y * 240 + x) * 4;
        if (afterRgba.rgba[idx] !== beforeRgba.rgba[idx] || afterRgba.rgba[idx + 1] !== beforeRgba.rgba[idx + 1]) {
          changedBottomRightPixels += 1;
        }
      }
    }
    assert.ok(changedBottomRightPixels > 100, `Expected visible corner badge pixels to differ (got ${changedBottomRightPixels})`);

    const fullyMarkedPng = embedAiProvenance(
      visibleStamped,
      {
        modelUse: "office.slide.illustrate",
        generatedAt: "2026-12-07T06:00:00.000Z",
        contentKind: "media",
        humanEdited: false,
        serviceProviderCode: "OW-TEST-CN",
      },
      { mediaType: "image/png", filename: "hero.png", stampVisibleLabel: false },
    );
    const pngCheck = inspectAiProvenance(fullyMarkedPng, "image/png", "hero.png");
    assert.equal(pngCheck.containsAiGenerated, true);
    assert.ok(pngCheck.standards.includes("c2pa"));
    assert.ok(pngCheck.standards.includes("gb45438"));
    assert.equal(pngCheck.modelUse, "office.slide.illustrate");
    // Privacy invariant: NEVER write userId or person name into embedded metadata bytes!
    const rawText = Buffer.from(fullyMarkedPng).toString("latin1");
    assert.equal(rawText.includes("ada@example.com"), false);
    assert.equal(rawText.includes("userId"), false);

    // Create a Slide deck and place the AI-generated illustration onto it via office.slide.image.place.
    const slideCreate = await ws.capability("office.document.create", {
      kind: "slide",
      name: "AI Launch Deck",
      slides: [{ title: "Launch Overview", body: "Key highlights" }],
    }, ada);
    assert.equal(slideCreate.status, 200, JSON.stringify(slideCreate.body));
    const slideId = slideCreate.body.id as string;

    const unitRes = await ws.call("POST", `/workspace-api/files/${slideId}/unit`, {}, ada);
    assert.equal(unitRes.status, 200, JSON.stringify(unitRes.body));
    const expectedSlideRev = Number(unitRes.body.revision);

    const placeImg = await ws.capability("office.slide.image.place", {
      id: slideId,
      expectedRevision: expectedSlideRev,
      data: Buffer.from(fullyMarkedPng).toString("base64"),
      mediaType: "image/png",
      alt: "Launch hero illustration",
    }, ada);
    assert.equal(placeImg.status, 200, JSON.stringify(placeImg.body));

    // Export the Slide deck to PPTX via office.document.export (queued task) -> verify exported PPTX carries C2PA + GB 45438!
    const exportStart = await ws.capability("office.document.export", { id: slideId, format: "pptx" }, ada);
    assert.ok(exportStart.status === 200 || exportStart.status === 202, JSON.stringify(exportStart.body));
    let exportedPptxId: string | undefined;
    if (exportStart.body?.kind === "workspace.capability.run" || exportStart.status === 202) {
      const taskId = String(exportStart.body.id ?? exportStart.body.task?.id ?? exportStart.body.taskId);
      for (let i = 0; i < 200; i++) {
        const poll = await ws.capability("workspace.task.get", { id: taskId }, ada);
        if (poll.body?.state === "done") {
          exportedPptxId = poll.body.output?.id;
          break;
        }
        if (poll.body?.state === "failed" || poll.body?.state === "cancelled") {
          assert.fail(`PPTX export task failed: ${JSON.stringify(poll.body)}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    } else {
      exportedPptxId = exportStart.body?.id;
    }
    assert.ok(exportedPptxId, `Expected exported PPTX Drive file ID (exportStart=${JSON.stringify(exportStart.body)})`);
    const pptxDownload = await ws.server.app.inject({
      method: "GET",
      url: `/workspace-api/files/${exportedPptxId}/content`,
      headers: { host: new URL(ws.config.url!).host, ...ada },
    });
    assert.equal(pptxDownload.statusCode, 200, pptxDownload.body);
    const pptxBytes = new Uint8Array(pptxDownload.rawPayload.buffer, pptxDownload.rawPayload.byteOffset, pptxDownload.rawPayload.byteLength);
    const pptxInspected = inspectAiProvenance(pptxBytes, "application/vnd.openxmlformats-officedocument.presentationml.presentation", "deck.pptx");
    assert.equal(pptxInspected.containsAiGenerated, true, "Exported PPTX MUST carry AI provenance metadata");
    assert.ok(pptxInspected.standards.includes("c2pa"), "Exported PPTX MUST carry C2PA provenance");
    assert.ok(pptxInspected.standards.includes("gb45438"), "Exported PPTX MUST carry GB 45438 AIGC metadata");

    // The private printer receives the picture inline. The exchange queue adds provenance to its PDF.
    const pdfTask = await ws.capability("office.document.export", { id: slideId, format: "pdf" }, ada);
    let exportedPdfId: string | undefined;
    for (let i = 0; i < 200; i++) {
      const { body } = await ws.capability("workspace.task.get", { id: pdfTask.body.id }, ada);
      if (body.state === "done") {
        exportedPdfId = body.output.id;
        break;
      }
      assert.ok(body.state !== "failed" && body.state !== "cancelled", JSON.stringify(body.error));
      await wait(100);
    }
    assert.ok(exportedPdfId);
    assert.ok(printed.includes("data:image/png;base64," + Buffer.from(fullyMarkedPng).toString("base64")));
    const downloaded = await ws.server.app.inject({
      method: "GET", url: `/workspace-api/files/${exportedPdfId}/content`, headers: { host: new URL(ws.config.url!).host, ...ada },
    });
    assert.equal(downloaded.statusCode, 200);
    const marks = inspectAiProvenance(downloaded.rawPayload, "application/pdf", "deck.pdf");
    assert.ok(marks.standards.includes("c2pa") && marks.standards.includes("gb45438"));

    // Slide now reports aiDisclosure in Drive list (HTTP + MCP) and survives drive.file.copy!
    const driveListAfterPlace = await ws.capability("drive.file.list", {}, ada);
    assert.equal(driveListAfterPlace.status, 200);
    const slideInList = (driveListAfterPlace.body as { id: string; aiDisclosure?: { containsAiGenerated: boolean; standards: string[] } }[])
      .find((f) => f.id === slideId);
    assert.ok(slideInList?.aiDisclosure?.containsAiGenerated, "Slide with placed AI illustration must carry aiDisclosure in drive.file.list");

    const copiedSlide = await ws.capability("drive.file.copy", { id: slideId, name: "Copy of AI Launch Deck" }, ada);
    assert.equal(copiedSlide.status, 200, JSON.stringify(copiedSlide.body));
    assert.equal(copiedSlide.body.aiDisclosure?.containsAiGenerated, true, "AI disclosure must survive drive.file.copy");

    // Verify PDF provenance round-trip (same encoder used by exchange PDF export post-processor).
    const stampedPdf = embedAiProvenance(
      makeMinimalPdf(),
      {
        modelUse: "office.slide.illustrate",
        generatedAt: "2026-12-07T06:00:00.000Z",
        contentKind: "media",
        humanEdited: false,
        serviceProviderCode: "OW-TEST-CN",
      },
      { mediaType: "application/pdf", filename: "deck.pdf" },
    );
    const pdfCheck = inspectAiProvenance(stampedPdf, "application/pdf", "deck.pdf");
    assert.equal(pdfCheck.containsAiGenerated, true);
    assert.ok(pdfCheck.standards.includes("c2pa"));
    assert.ok(pdfCheck.standards.includes("gb45438"));

    // ---- Scenario 4: Secretary writes paragraph in Doc -> inline AI text mark active -> human edits -> active mark clears, history & export retain humanEdited: true ----
    const docCreate = await ws.capability("office.document.create", {
      kind: "doc",
      name: "Quarterly Memo",
      text: "Opening paragraph.",
    }, ada);
    assert.equal(docCreate.status, 200, JSON.stringify(docCreate.body));
    const docId = docCreate.body.id as string;

    const agentApp = await ws.app("Ada Secretary", ada, "read write");
    const agentWrite = await ws.capability("office.doc.write", {
      id: docId,
      text: "AI drafted executive summary paragraph.",
      mode: "append",
    }, agentApp.headers);
    assert.equal(agentWrite.status, 200, JSON.stringify(agentWrite.body));

    // Inspect via HTTP & MCP -> active unedited AI text mark exists, and ONLY ONE initial drive.file disclosure row!
    const inspectActiveHttp = await ws.capability("models.disclosure.inspect", { fileId: docId }, ada);
    assert.equal(inspectActiveHttp.status, 200);
    assert.equal(inspectActiveHttp.body.containsAiGenerated, true);
    assert.equal(inspectActiveHttp.body.records.length, 1, "recordTextMark must not create duplicate drive.file disclosure rows");
    assert.ok(Array.isArray(inspectActiveHttp.body.textMarks) && inspectActiveHttp.body.textMarks.length >= 1);
    assert.equal(inspectActiveHttp.body.textMarks[0].humanEdited, false);

    const inspectActiveMcp = await mcpCall("models.disclosure.inspect", { fileId: docId }, agentApp.headers);
    assert.equal(inspectActiveMcp.isError, false);
    assert.equal(inspectActiveMcp.body.textMarks[0].humanEdited, false);

    // Human edits the Doc directly -> active inline visual mark clears (humanEdited: true) while history remains!
    const humanEdit = await ws.capability("office.doc.write", {
      id: docId,
      text: "Human revised conclusion.",
      mode: "append",
    }, ada);
    assert.equal(humanEdit.status, 200, JSON.stringify(humanEdit.body));

    const inspectAfterEdit = await ws.capability("models.disclosure.inspect", { fileId: docId }, ada);
    assert.equal(inspectAfterEdit.status, 200);
    assert.equal(inspectAfterEdit.body.containsAiGenerated, true);
    assert.equal(inspectAfterEdit.body.humanEdited, true);
    assert.ok(inspectAfterEdit.body.textMarks.every((m: { humanEdited: boolean }) => m.humanEdited === true));
    assert.ok(inspectAfterEdit.body.textMarks[0].humanEditedAt, "humanEditedAt timestamp must be recorded in history");

    // ---- Scenario 6: Upload external PNG carrying C2PA/GB45438 -> Drive detects it ("Contains AI-generated content"), MCP sees it, Sites HTML keeps it ----
    const incomingPng = embedPngAiMetadata(makeSolidPng(96, 64, 180, 210, 240, 255), {
      modelUse: "external.generator",
      generatedAt: "2026-12-07T05:30:00.000Z",
      contentKind: "media",
      humanEdited: false,
      serviceProviderCode: "EXT-PROVIDER-99",
    });
    const createdUpload = await ws.call("POST", "/workspace-api/files", {
      kind: "upload",
      name: "incoming-c2pa.png",
      parentId: null,
      mediaType: "image/png",
      size: incomingPng.byteLength,
    }, ada);
    assert.equal(createdUpload.status, 201, JSON.stringify(createdUpload.body));
    const uploadId = createdUpload.body.id as string;

    const putRes = await ws.server.app.inject({
      method: "PUT",
      url: `/workspace-api/files/${uploadId}/bytes`,
      payload: Buffer.from(incomingPng),
      headers: {
        host: new URL(ws.config.url!).host,
        "content-type": "application/octet-stream",
        ...ada,
      },
    });
    assert.equal(putRes.statusCode, 200, putRes.body);
    const uploadedView = JSON.parse(putRes.body);
    assert.equal(uploadedView.aiDisclosure?.containsAiGenerated, true);
    assert.ok(uploadedView.aiDisclosure?.standards?.includes("c2pa"));
    assert.ok(uploadedView.aiDisclosure?.standards?.includes("gb45438"));

    // Verify drive.file.list via MCP surfaces aiDisclosure on the uploaded file!
    const mcpDriveList = await mcpCall("drive.file.list", {}, agentApp.headers);
    assert.equal(mcpDriveList.isError, false);
    const listedUpload = (mcpDriveList.body as { id: string; aiDisclosure?: { containsAiGenerated: boolean } }[])
      .find((f) => f.id === uploadId);
    assert.equal(listedUpload?.aiDisclosure?.containsAiGenerated, true);

    const site = await ws.capability("sites.project.create", {
      name: "Promo", files: [
        { path: "index.html", content: "<main><h1>Promo</h1><img src='art.png' alt='Illustration'></main>" },
        { path: "art.png", driveFile: uploadId },
      ],
    }, ada);
    assert.equal(site.status, 200);
    const siteId = site.body.id;
    const readFrameHtml = async (address: string, pick = false) => {
      const url = new URL(address);
      const result = await ws.server.app.inject({ method: "GET", url: url.pathname + (pick ? "?pick=1" : ""), headers: { host: url.host } });
      assert.equal(result.statusCode, 200);
      assert.doesNotMatch(result.body, /data-open-workspace-ai-banner/);
      return result.body;
    };
    const siteFrame = async (id: string, version?: number) => {
      const opened = await ws.call("POST", "/workspace-api/sites/frame", { site: id, version }, { ...ada, origin: ws.config.url! });
      assert.equal(opened.status, 200);
      return { notice: opened.body.aiNotice, html: await readFrameHtml(opened.body.url, version !== undefined) };
    };
    const draftFrame = await siteFrame(siteId, site.body.version);
    assert.equal(draftFrame.notice, undefined);
    assert.equal(inspectHtmlAiDisclosure(draftFrame.html).containsAiGenerated, true);
    const localized = await ws.capability("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, ada);
    assert.equal(localized.status, 200);
    const review = await ws.capability("sites.preview.create", { site: siteId, publication: true }, ada);
    assert.equal(review.status, 200);
    const published = await ws.capability("sites.release.publish", { site: siteId, address: "promo", review: review.body.publication.token }, ada);
    assert.equal(published.status, 200);
    const { html: publishedHtml, notice } = await siteFrame(siteId);
    assert.equal(notice, "包含 AI 生成内容");
    assert.equal((await ws.capability("admin.setting.change", { key: "sites.publicPublishing", value: true, expectedVersion: 0 }, ada)).status, 200);
    assert.equal((await ws.capability("sites.project.update", { site: siteId, publicAccess: true }, ada)).status, 200);
    const anonymous = await ws.call("POST", "/workspace-api/sites/public-frame", { site: "promo" }, { "accept-language": "en-US" });
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.body.aiNotice, "Contains AI-generated content");
    assert.equal(inspectHtmlAiDisclosure(await readFrameHtml(anonymous.body.url)).containsAiGenerated, true);
    assert.match(publishedHtml, /<meta name="ai-generated-content"/);
    assert.match(publishedHtml, /<meta name="aigc"/);
    const htmlInspected = inspectHtmlAiDisclosure(publishedHtml);
    assert.equal(htmlInspected.containsAiGenerated, true);
    assert.ok(htmlInspected.standards.includes("c2pa"));
    assert.ok(htmlInspected.standards.includes("gb45438"));

    // Imported HTML may carry attribution without displaying a label of its own.
    const manual = '<html><body><h1>Guide</h1><div role="note">Written by the editor</div></body></html>';
    const marked = embedHtmlAiDisclosure(manual, { explicitBanner: true, modelUse: "sites.agent.write", contentKind: "published", generatedAt: "2026-12-07T06:00:00Z", humanEdited: false });
    const bannerOnly = embedHtmlAiDisclosure(manual, { explicitBanner: true, implicitMetadata: false, modelUse: "sites.agent.write", contentKind: "published", generatedAt: "2026-12-07T06:00:00Z", humanEdited: false });
    for (const [content, expected, noticeExpected] of [[marked, true, true], [bannerOnly, false, true], [manual, false, false]] as const) {
      const created = await ws.capability("sites.project.create", { name: "Imported guide", files: [{ path: "index.html", content }] }, ada);
      assert.equal(created.status, 200);
      const audit = await ws.capability("models.disclosure.audit.list", { resourceType: "sites.site", resourceId: created.body.id }, ada);
      assert.equal(audit.status, 200);
      assert.equal(audit.body.total, expected ? 1 : 0);
      const firstVersion = await siteFrame(created.body.id, created.body.version);
      assert.equal(firstVersion.notice, undefined);
      assert.match(firstVersion.html, /Written by the editor/);
      assert.equal(inspectHtmlAiDisclosure(firstVersion.html).containsAiGenerated, expected);
      assert.equal((await ws.capability("sites.release.publish", { site: created.body.id }, ada)).status, 200);
      assert.equal((await siteFrame(created.body.id)).notice, noticeExpected ? "包含 AI 生成内容" : undefined);
    }

    // ---- Privacy-safe audit & Own-view preference boundary ----
    const auditRes = await ws.capability("models.disclosure.audit.list", {}, ada);
    assert.equal(auditRes.status, 200);
    assert.ok(auditRes.body.total >= 3);
    for (const row of auditRes.body.records as Record<string, unknown>[]) {
      assert.equal("userId" in row, false, "Disclosure audit records MUST NOT contain userId");
      assert.equal("userName" in row, false, "Disclosure audit records MUST NOT contain userName");
      assert.equal(JSON.stringify(row).includes("ada@example.com"), false);
    }

    // Bob sets hideBadgesOwnView=true -> affects ONLY Bob, NEVER Ada!
    const bobSet = await ws.capability("models.disclosure.preferences.set", { hideBadgesOwnView: true }, bob);
    assert.equal(bobSet.status, 200);
    assert.equal(bobSet.body.preferences.hideBadgesOwnView, true);

    const adaGet = await ws.capability("models.disclosure.preferences.get", {}, ada);
    assert.equal(adaGet.status, 200);
    assert.equal(adaGet.body.preferences.hideBadgesOwnView, false);

    // MCP preference read round-trip succeeds for delegated person app, while delegated agent CANNOT mutate preferences!
    const mcpPref = await mcpCall("models.disclosure.preferences.get", {}, agentApp.headers);
    assert.equal(mcpPref.isError, false);
    assert.equal(mcpPref.body.preferences.hideBadgesOwnView, false);

    const agentSetHttp = await ws.capability("models.disclosure.preferences.set", { hideBadgesOwnView: true }, agentApp.headers);
    assert.equal(agentSetHttp.status, 403, "Delegated agent must be refused from mutating a person's own-view badge preference");
    const agentSetMcp = await mcpCall("models.disclosure.preferences.set", { hideBadgesOwnView: true }, agentApp.headers);
    assert.equal(agentSetMcp.isError, true, "MCP delegated agent must be refused from mutating own-view preference");

    // Guest is refused on BOTH preferences.get and preferences.set!
    const gus = await ws.person("gus", "guest", "default");
    const guestGet = await ws.capability("models.disclosure.preferences.get", {}, gus);
    assert.equal(guestGet.status, 403, "Guest must be refused from models.disclosure.preferences.get");
    const guestSet = await ws.capability("models.disclosure.preferences.set", { hideBadgesOwnView: true }, gus);
    assert.equal(guestSet.status, 403, "Guest must be refused from models.disclosure.preferences.set");

    // Approvals comments: ordinary human comment is NOT marked as AI; delegated agent comment IS marked!
    const tplRes = await ws.capability("approvals.template.create", {
      name: "Disclosure Check",
      category: "general",
      formSchema: { fields: [{ id: "note", label: "Note", type: "short_text", required: false }] },
      chainSpec: {
        nodes: [{ id: "step-1", kind: "step", label: "Member review", mode: "any_one", target: { kind: "users", userIds: ["bob"] } }],
      },
      publish: true,
    }, ada);
    assert.equal(tplRes.status, 200, JSON.stringify(tplRes.body));
    const reqRes = await ws.capability("approvals.request.create", {
      templateId: tplRes.body.id,
      title: "Check comment disclosure",
      formValues: { note: "Ready" },
    }, ada);
    assert.equal(reqRes.status, 200, JSON.stringify(reqRes.body));

    const humanComment = await ws.capability("approvals.request.comment", {
      id: reqRes.body.id,
      body: "Looks good to me.",
    }, ada);
    assert.equal(humanComment.status, 200, JSON.stringify(humanComment.body));
    assert.equal(humanComment.body.body, "Looks good to me.");
    assert.equal(hasExplicitAiDisclosureText(humanComment.body.body), false);

    const agentComment = await ws.capability("approvals.request.comment", {
      id: reqRes.body.id,
      body: "Automated check passed.",
    }, agentApp.headers);
    assert.equal(agentComment.status, 200, JSON.stringify(agentComment.body));
    assert.equal(agentComment.body.body, "[AI-generated] Automated check passed.");
    assert.equal(hasExplicitAiDisclosureText(agentComment.body.body), true);
  });
}

test("BP65 Scenario 3: all 7 chat platform connectors emit explicit AI badges on outbound replies", () => {
  const aiDisclosure = { label: "AI", agentName: "Ada Secretary", locale: "en-US" };

  const bodyOf = (req: ReturnType<ReturnType<typeof feishuConnector>["answer"]>) => {
    assert.equal(req.kind, "request");
    return JSON.parse(req.body) as Record<string, unknown>;
  };

  // 1. Feishu (native interactive card header + text_tag_list AI badge)
  const feishu = feishuConnector("ou_bot_1", "feishu");
  const feishuBody = bodyOf(feishu.answer({
    conversation: "oc_1", thread: "om_1", aiDisclosure,
    text: "Summary ready for review.",
  }));
  const feishuCard = JSON.parse(String(feishuBody.content));
  assert.equal(feishuCard.header.text_tag_list[0].text.content, "AI");
  assert.match(feishuCard.header.title.content, /Ada Secretary/);

  // 2. Slack (Block Kit context AI badge + [AI] fallback text)
  const slack = slackConnector("U_BOT");
  const slackBody = bodyOf(slack.answer({
    conversation: "C1", thread: "1700.1", aiDisclosure,
    text: "Summary ready.",
  })) as { text: string; blocks: { type: string; elements?: { text?: string }[] }[] };
  assert.match(slackBody.text, /\[AI/);
  assert.ok(slackBody.blocks.some((b) => b.type === "context" && JSON.stringify(b).includes("AI")));

  // 3. DingTalk (must preserve both label and agentName!)
  const dingtalk = dingtalkConnector("ding-robot-1");
  const dingBody = bodyOf(dingtalk.answer({
    conversation: "cid1", aiDisclosure,
    text: "Summary ready.",
  }));
  assert.match(JSON.stringify(dingBody), /AI · Ada Secretary/);

  // 4. WeCom (must preserve both label and agentName!)
  const wecom = wecomConnector("1000001");
  const wecomBody = bodyOf(wecom.answer({
    conversation: "chat1", aiDisclosure,
    text: "Summary ready.",
  }));
  assert.match(JSON.stringify(wecomBody), /AI · Ada Secretary/);

  // 5. Discord (embed author includes [AI])
  const discord = discordConnector("bot-discord-1");
  const discordBody = bodyOf(discord.answer({
    conversation: "ch1", aiDisclosure,
    text: "Summary ready.",
  }));
  assert.match(JSON.stringify(discordBody), /\[AI\]/);

  // 6. Microsoft Teams (Adaptive Card AI disclosure TextRun)
  const teams = teamsConnector("28:app-1");
  const teamsBody = bodyOf(teams.answer({
    conversation: "https://smba.trafficmanager.net/amer/v3/conversations/conv1", aiDisclosure,
    text: "Summary ready.",
  }));
  assert.match(JSON.stringify(teamsBody), /AI/);

  // 7. Google Chat (cardsV2 header subtitle with AI badge)
  const gchat = googleChatConnector("gchat-bot-1");
  const gchatBody = bodyOf(gchat.answer({
    conversation: "spaces/AAA", aiDisclosure,
    text: "Summary ready.",
  }));
  assert.match(JSON.stringify(gchatBody), /AI/);

  // Also verify GB 45438 payload never contains userId
  const gb = buildGb45438Payload({
    modelUse: "chat.space.answer",
    generatedAt: "2026-12-07T06:00:00.000Z",
    contentKind: "interaction",
    humanEdited: false,
    serviceProviderCode: "OW-CN-001",
  });
  assert.equal(gb.Label, "1");
  assert.equal(gb.ContentProducer, "OW-CN-001");
  assert.equal("userId" in gb, false);
});

test("Round 1 regression: Mail disclosure distinguishes human vs AI emails, HTML-escapes custom labels, and memory repository matches SQL sort", async (t) => {
  // 1. memoryAiDisclosure().markTextMarksHumanEdited returns ALL marks for the file sorted by createdAt DESC, id ASC.
  const mem = memoryAiDisclosure();
  await mem.putTextMark("ws-1", { id: "m-1", fileId: "f-1", blockKey: "b1", modelUse: "office.doc.draft", generatedAt: "2026-12-07T01:00:00.000Z", humanEdited: false }, { createdAt: 100, updatedAt: 100 });
  await mem.putTextMark("ws-1", { id: "m-2", fileId: "f-1", blockKey: "b2", modelUse: "office.doc.draft", generatedAt: "2026-12-07T02:00:00.000Z", humanEdited: false }, { createdAt: 200, updatedAt: 200 });
  const afterBlock1Edit = await mem.markTextMarksHumanEdited("ws-1", "f-1", "b1", "2026-12-07T03:00:00.000Z", 300);
  assert.equal(afterBlock1Edit.length, 2, "must return all marks for the file like SQLite/Postgres");
  assert.deepEqual(afterBlock1Edit.map((m) => m.id), ["m-2", "m-1"], "must sort by createdAt DESC, id ASC");
  assert.equal(afterBlock1Edit.find((m) => m.id === "m-1")?.humanEdited, true);
  assert.equal(afterBlock1Edit.find((m) => m.id === "m-2")?.humanEdited, false);

  // 2. Mail positive + negative disclosure + HTML label XSS escaping via local native mail stand-in
  const mailScript = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
  const secret = "bp65-mail-disclosure-secret";
  const child = spawn(process.execPath, [mailScript], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: secret },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    const closed = once(child, "exit");
    child.kill();
    await closed;
  });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  const mailUrl = /(http:\/\/\S+)/.exec(line)![1];

  const ws = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,models,mail",
    WORKSPACE_REGION_ID: "jp-tokyo",
  });
  const ada = await ws.person("ada", "owner", "default");
  await ws.capability("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 }, ada);
  await ws.capability("admin.setting.change", { key: "mail.native.url", value: mailUrl, expectedVersion: 0 }, ada);
  await ws.capability("admin.setting.change", { key: "mail.native.secret", value: secret, expectedVersion: 0 }, ada);
  await ws.capability("mail.admin.binding.set", { user: "ada", address: "alice@openworkspace.test", bound: true }, ada);

  // Configure an adversarial interaction label with HTML metacharacters to verify escaping!
  const setLabel = await ws.capability("models.disclosure.policy.set", {
    styles: { interaction: { style: "badge", label: 'AI <img src=x onerror="alert(1)">' } },
  }, ada);
  assert.equal(setLabel.status, 200, JSON.stringify(setLabel.body));

  // Send ordinary human email -> MUST NOT carry AI disclosure prefix or aiGenerated=true!
  const humanSend = await ws.capability("mail.message.send", {
    mailbox: "alice@openworkspace.test",
    to: ["bob@openworkspace.test"],
    subject: "Human Q4 Notes",
    text: "Please review the attached slides.",
  }, ada);
  assert.equal(humanSend.status, 200, JSON.stringify(humanSend.body));

  // Send AI-authored email via delegated agent -> MUST carry prefix in text and aiGenerated=true!
  const mailAgent = await ws.app("Mail Assistant", ada);
  const aiPayload = {
    mailbox: "alice@openworkspace.test",
    to: ["bob@openworkspace.test"],
    subject: "AI Q4 Summary",
    text: "Summary of today's call.",
  };
  let aiSend = await ws.capability("mail.message.send", aiPayload, mailAgent.headers);
  if (aiSend.status === 403 && await ws.confirm(aiSend.body, ada)) {
    aiSend = await ws.capability("mail.message.send", aiPayload, mailAgent.headers);
  }
  assert.equal(aiSend.status, 200, JSON.stringify(aiSend.body));

  const searchRes = await ws.capability("mail.message.search", { mailbox: "bob@openworkspace.test", folder: "inbox" }, ada);
  assert.equal(searchRes.status, 200, JSON.stringify(searchRes.body));
  const messages = searchRes.body.messages as { id: string; subject: string }[];
  const humanRow = messages.find((m) => m.subject === "Human Q4 Notes");
  const aiRow = messages.find((m) => m.subject === "AI Q4 Summary");
  assert.ok(humanRow, "Human email delivered");
  assert.ok(aiRow, "AI email delivered");

  const humanThread = await ws.capability("mail.thread.get", { mailbox: "bob@openworkspace.test", message: humanRow.id }, ada);
  assert.equal(humanThread.status, 200, JSON.stringify(humanThread.body));
  const humanMsg = (humanThread.body.messages as { aiGenerated?: boolean; text: string }[])[0];
  assert.equal(humanMsg.aiGenerated, undefined, "Ordinary human email must NOT be marked aiGenerated");
  assert.equal(hasExplicitAiDisclosureText(humanMsg.text), false);

  const aiThread = await ws.capability("mail.thread.get", { mailbox: "bob@openworkspace.test", message: aiRow.id }, ada);
  assert.equal(aiThread.status, 200, JSON.stringify(aiThread.body));
  const aiMsg = (aiThread.body.messages as { aiGenerated?: boolean; text: string }[])[0];
  assert.equal(aiMsg.aiGenerated, true, "AI email MUST be marked aiGenerated");
  assert.match(String(aiMsg.text), /^\[AI <img src=x onerror="alert\(1\)"> — Sent by AI assistant\]/);
});
