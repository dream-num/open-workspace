import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { IDocumentData } from "@univerjs/core";
import type { ISlideData } from "@univerjs-pro/slides";
import type { DocumentWorktree } from "@open-workspace/core/office-review";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { FileSource } from "@univerjs-pro/collaboration-file-service";
import { accountsServer, almostNothing, type Headers } from "./testing.ts";

/*
 * Illustrations in slides and images in documents (BP19 step F; GEN-009, GEN-010, GEN-011, GEN-012, GEN-014,
 * GEN-AT-10), over HTTP and MCP on SQLite and PostgreSQL. The image engine is the stand-in of tests/support; no real
 * provider is called.
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));

interface DrawnRequest { path: string; model: string; prompt?: string; size?: string }
const drawnRequests = async () =>
  ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as DrawnRequest[])
    .filter((request) => request.path === "/v1/images/generations");

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${title}`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "office-illustrations-"));
      const variables: Record<string, string> = { WORKSPACE_DATABASE: kind, WORKSPACE_DATA: directory, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
      let postgres: TestPostgres | undefined;
      try {
        if (kind === "postgres") {
          postgres = await startTestPostgres();
          variables.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, variables);
      } finally {
        context.after(async () => {
          try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
        });
      }
    });
  }
}

async function workspace(context: TestContext, variables: Record<string, string>) {
  const server = await accountsServer(context, variables);
  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "admin", "default", 600_000);
  const bob = await server.person("bob", "member", "default", 600_000);
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object, who: Headers = ada) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (id: string, input: object, who: Headers = ada) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  const revision = async (id: string) => (await server.call("POST", `/workspace-api/files/${id}/unit`, {}, ada)).body.revision as number;
  const snapshot = async <T>(id: string, who: Headers = ada, match?: (snap: T) => boolean): Promise<T> => {
    const deadline = Date.now() + 5_000;
    let last: T | undefined;
    while (true) {
      const response = await server.call("GET", `/workspace-api/files/${id}/content`, undefined, who);
      assert.equal(response.status, 200, `content ${id}: ${response.status} ${JSON.stringify(response.body)}`);
      last = (typeof response.body === "string" ? JSON.parse(response.body) : response.body) as T;
      if (!match || match(last) || Date.now() >= deadline) return last;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };
  const baseUrl = await server.server.app.listen({ host: "127.0.0.1", port: 0 });
  const enableIllustrations = async () => {
    const connection = (await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).id as string;
    await ok("models.connection.test", { id: connection });
    const feature = ((await ok("models.feature.list", {})).features as { id: string; version: number }[]).find((entry) => entry.id === "office.illustrations")!;
    await ok("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use: "office.illustration", model: { connection, model: "gpt-image-1" } }] });
  };
  return { server, ada, bob, ok, tool, revision, snapshot, baseUrl, enableIllustrations };
}

scenario("GEN-AT-10: Ada creates and inserts an illustration in Slides and an image in Docs/Smart Docs over HTTP and MCP, with strict access, revision and MIME checks", async (context, variables) => {
  const { server, ada, bob, ok, tool, revision, snapshot, baseUrl, enableIllustrations } = await workspace(context, variables);

  // While the feature is off, both generation capabilities are refused with the reason.
  const offSlide = await server.capability("office.slide.illustrate", { prompt: "Blue bridge at dawn" }, ada);
  assert.equal(offSlide.status, 403);
  assert.match(offSlide.body.message, /Illustrations and images is turned off/);
  const offDoc = await server.capability("office.doc.illustrate", { prompt: "River diagram" }, ada);
  assert.equal(offDoc.status, 403);

  await enableIllustrations();

  // 1. Slides: create presentation, generate illustration preview, verify nothing changed yet, then insert on click.
  const deckId = (await ok("office.document.create", {
    kind: "slide",
    name: "East Bridge Deck",
    slides: [{ layout: "title_and_body", title: "East Bridge Reopening", body: "Load test passed\nTwo piers rebuilt", notes: "Opening remarks." }],
  })).id as string;
  const deckRev = await revision(deckId);
  const deckBefore = await ok("office.slide.read", { id: deckId }) as { width: number; height: number; slides: { id: string; elements: { id: string; type: string }[] }[] };
  const slideId = deckBefore.slides[0].id;
  assert.equal(deckBefore.slides[0].elements.filter((el) => el.type === "image").length, 0);

  // Brief prompt with slideId automatically includes slide context in the image prompt.
  const slidePreview = await ok("office.slide.illustrate", {
    id: deckId,
    slideId,
    expectedRevision: deckRev,
    prompt: "Sunrise arch bridge",
    style: "flat illustration",
    shape: "landscape",
  }) as { image: { data: string; mediaType: string; width: number; height: number; shape: string; alt: string }; slideId: string };
  assert.equal(slidePreview.image.mediaType, "image/png");
  assert.equal(slidePreview.image.shape, "landscape");
  assert.equal(slidePreview.image.width, 24);
  assert.equal(slidePreview.image.height, 16);
  assert.equal(slidePreview.slideId, slideId);
  const requestsAfterSlide = await drawnRequests();
  assert.equal(requestsAfterSlide.length, 1);
  assert.match(requestsAfterSlide[0].prompt ?? "", /Sunrise arch bridge/);
  assert.match(requestsAfterSlide[0].prompt ?? "", /Style: flat illustration\./);
  assert.match(requestsAfterSlide[0].prompt ?? "", /East Bridge Reopening/);
  assert.equal(requestsAfterSlide[0].size, "1536x1024");

  // Nothing was written before placement.
  const deckStillEmpty = await ok("office.slide.read", { id: deckId }) as { slides: { elements: { type: string }[] }[] };
  assert.equal(deckStillEmpty.slides[0].elements.filter((el) => el.type === "image").length, 0);

  // Place illustration over MCP at expectedRevision.
  const placedSlide = await tool("office.slide.image.place", {
    id: deckId,
    slideId,
    expectedRevision: deckRev,
    data: slidePreview.image.data,
    mediaType: slidePreview.image.mediaType,
    alt: "East Bridge <script>alert(1)</script> sunrise",
  });
  assert.equal(placedSlide.refused, false, JSON.stringify(placedSlide.output));
  const slideEl = placedSlide.output.element as { id: string; type: string; left: number; top: number; width: number; height: number; alt: string; sourceType: string; fileId?: string };
  assert.equal(slideEl.type, "image");
  assert.equal(slideEl.sourceType, "UUID");
  assert.ok(slideEl.fileId, "collaborative server stores embedded image via UniverFileService");
  assert.doesNotMatch(slideEl.alt, /[<>]/);
  assert.ok(slideEl.left >= 0 && slideEl.top >= 0);
  assert.ok(slideEl.left + slideEl.width <= deckBefore.width);
  assert.ok(slideEl.top + slideEl.height <= deckBefore.height);

  // Verify the saved Univer Slide snapshot holds the image element cleanly.
  const slideSnap = await snapshot<ISlideData>(deckId, ada, (s) => Boolean(s.slides[slideId]?.elements[slideEl.id]));
  const savedSlideEl = slideSnap.slides[slideId]?.elements[slideEl.id];
  assert.equal(savedSlideEl?.type, "image");
  assert.equal(savedSlideEl?.source, slideEl.fileId);

  // The picture is a part of the presentation's Drive file (OD2), read with the presentation named, under its access:
  // Ada gets the PNG bytes, Bob (unshared) gets 403.
  assert.ok(((await ok("drive.file.part.list", { id: deckId })) as { name: string }[]).some((part) => part.name === slideEl.fileId));
  const adaImg = await fetch(`${baseUrl}/universer-api/file/${slideEl.fileId}/download?unitID=${deckId}`, { headers: ada });
  assert.equal(adaImg.status, 200);
  assert.equal(adaImg.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await adaImg.arrayBuffer()).toString("base64"), slidePreview.image.data);
  const bobImg = await fetch(`${baseUrl}/universer-api/file/${slideEl.fileId}/download?unitID=${deckId}`, { headers: bob });
  assert.equal(bobImg.status, 403);

  // Stale revision is refused (GEN-011).
  const staleSlide = await tool("office.slide.image.place", {
    id: deckId,
    slideId,
    expectedRevision: deckRev,
    data: slidePreview.image.data,
    mediaType: "image/png",
  });
  assert.equal(staleSlide.refused, true);
  assert.match(String(staleSlide.output), /revision changed/i);

  // Declared event recorded for slide image placement (GEN-014).
  const slideRevAfter = await revision(deckId);
  const eventsAfterSlide = (await ok("admin.event.list", { type: "office.document.changed", limit: 20 })) as { subject?: string; data: { capability: string; revision: number } }[];
  assert.ok(eventsAfterSlide.some((event) => event.subject === deckId && event.data.capability === "office.slide.image.place" && event.data.revision === slideRevAfter));

  // 2. Docs & Smart Docs: generate image preview over MCP, verify unchanged, then place into both Doc and Smart Doc.
  const docId = (await ok("office.document.create", { kind: "doc", name: "Bridge Report", text: "# Overview\nFirst paragraph.\nSecond paragraph." })).id as string;
  const smartId = (await ok("office.document.create", { kind: "smartdoc", name: "Bridge Smart Doc", text: "# Smart Overview\nBody text." })).id as string;
  const docRev = await revision(docId);
  const smartRev = await revision(smartId);

  const docPreview = await tool("office.doc.illustrate", {
    id: docId,
    expectedRevision: docRev,
    prompt: "River arch schematic",
    style: "clean technical diagram",
    shape: "square",
  });
  assert.equal(docPreview.refused, false, JSON.stringify(docPreview.output));
  const docImage = docPreview.output.image as { data: string; mediaType: string; width: number; height: number; shape: string; alt: string };
  assert.equal(docImage.mediaType, "image/png");
  assert.equal(docImage.width, 16);
  assert.equal(docImage.height, 16);

  // Document unchanged before placement.
  const docSnapBefore = await snapshot<IDocumentData>(docId);
  assert.equal(docSnapBefore.drawingsOrder?.length ?? 0, 0);

  // Place image at the end of traditional Doc over HTTP.
  const placedDoc = await ok("office.doc.image.place", {
    id: docId,
    expectedRevision: docRev,
    data: docImage.data,
    mediaType: docImage.mediaType,
    alt: "River arch schematic",
  }) as { drawingId: string; width: number; height: number; alt: string; sourceType: string; fileId?: string };
  assert.equal(placedDoc.sourceType, "UUID");
  assert.ok(placedDoc.fileId);
  const docSnapAfter = await snapshot<IDocumentData>(docId, ada, (s) => Boolean(s.drawingsOrder?.includes(placedDoc.drawingId)));
  assert.ok(docSnapAfter.drawingsOrder?.includes(placedDoc.drawingId));
  assert.equal(docSnapAfter.drawings?.[placedDoc.drawingId]?.title, "River arch schematic");
  assert.ok(docSnapAfter.body?.customBlocks?.some((block) => block.blockId === placedDoc.drawingId));

  // Place image before a specific paragraph in Smart Doc over MCP.
  const smartSnapBefore = await snapshot<IDocumentData>(smartId);
  const secondParagraphId = smartSnapBefore.body?.paragraphs?.[1]?.paragraphId;
  assert.ok(secondParagraphId, "smart doc has a second paragraph");
  const placedSmart = await tool("office.doc.image.place", {
    id: smartId,
    expectedRevision: smartRev,
    data: docImage.data,
    mediaType: docImage.mediaType,
    alt: "Smart doc figure",
    beforeParagraph: secondParagraphId,
    width: 320,
  });
  assert.equal(placedSmart.refused, false, JSON.stringify(placedSmart.output));
  const smartSnapAfter = await snapshot<IDocumentData>(smartId, ada, (s) => Boolean(s.drawingsOrder?.includes(placedSmart.output.drawingId)));
  assert.ok(smartSnapAfter.drawingsOrder?.includes(placedSmart.output.drawingId));
  assert.ok(smartSnapAfter.body?.customBlocks?.some((block) => block.blockId === placedSmart.output.drawingId));

  // Model usage recorded for office.illustration (GEN-010).
  const usage = (await ok("models.usage.list", { use: "office.illustration", limit: 10 })) as { use: string; model: string; operation: string; outcome: string }[];
  assert.ok(Array.isArray(usage) && usage.length >= 2, `expected >= 2 usage entries, got ${JSON.stringify(usage)}`);
  assert.ok(usage.every((entry) => entry.use === "office.illustration" && entry.model === "gpt-image-1" && entry.operation === "draw" && entry.outcome === "done"));

  // 3. Access control & security guards (GEN-012):
  const beforeRefusals = (await drawnRequests()).length;
  // Unreadable presentation refused before any model call.
  const deniedSlide = await server.capability("office.slide.illustrate", { id: deckId, prompt: "Sneaky picture" }, bob);
  assert.equal(deniedSlide.status, 404);
  // Share doc read-only with Bob: Bob cannot place an image into it.
  await ok("drive.access.grant", { id: docId, subject: { kind: "user", id: "bob" }, role: "viewer" });
  const docRevNow = await revision(docId);
  const viewerPlace = await tool("office.doc.image.place", { id: docId, expectedRevision: docRevNow, data: docImage.data, mediaType: "image/png" }, bob);
  assert.equal(viewerPlace.refused, true);
  assert.match(String(viewerPlace.output), /edit access/i);

  // Protected file refused before any model call and on placement.
  const sensitive = (await server.call("POST", "/workspace-api/files", { kind: "folder", name: "Boardroom", parentId: null }, ada)).body.id as string;
  const lockedSlide = (await ok("office.document.create", { kind: "slide", name: "Secret Deck", folder: sensitive })).id as string;
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: sensitive }, reverifyHours: 1, approvers: "administrators" });
  const guardedSlide = await server.capability("office.slide.illustrate", { id: lockedSlide, prompt: "Bridge" }, ada);
  assert.equal(guardedSlide.status, 403);
  const guardedPlace = await server.capability("office.slide.image.place", { id: lockedSlide, expectedRevision: 0, data: docImage.data, mediaType: "image/png" }, ada);
  assert.equal(guardedPlace.status, 403);
  assert.equal((await drawnRequests()).length, beforeRefusals, "no model call happened on refused requests");

  // MIME/SSRF guards: reject external URL, SVG, and mismatched bytes.
  const urlReject = await server.capability("office.doc.image.place", { id: docId, expectedRevision: docRevNow, data: "https://evil.example/img.png", mediaType: "image/png" }, ada);
  assert.equal(urlReject.status, 400);
  const svgReject = await server.capability("office.doc.image.place", { id: docId, expectedRevision: docRevNow, data: Buffer.from("<svg/>").toString("base64"), mediaType: "image/png" }, ada);
  assert.equal(svgReject.status, 400);
});

scenario("GEN-011 / AP5: an agent's placed slide illustration goes to its worktree when agent changes need review", async (context, variables) => {
  const { server, ada, ok, revision, snapshot, enableIllustrations } = await workspace(context, variables);
  await enableIllustrations();

  // Turn on worktrees for the organization and enable agent-change review on a presentation.
  const setting = ((await ok("admin.setting.list", { scope: "organization" })) as { key: string; own?: { version: number } }[])
    .find((entry) => entry.key === "features.worktree.enabled");
  await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: setting?.own?.version ?? 0 });

  const deckId = (await ok("office.document.create", {
    kind: "slide",
    name: "Reviewed Deck",
    slides: [{ layout: "title_and_body", title: "Main Title", body: "Original bullet" }],
  })).id as string;
  await ok("office.review.update", { id: deckId, enabled: true, expectedVersion: 0 });
  const deckRev = await revision(deckId);
  const deckBefore = await ok("office.slide.read", { id: deckId }) as { slides: { id: string }[] };
  const slideId = deckBefore.slides[0].id;

  const preview = await ok("office.slide.illustrate", { prompt: "Review diagram", shape: "landscape" }) as { image: { data: string; mediaType: string } };

  // Call as an external agent with app delegation.
  const assistant = await server.app("Slides assistant", ada);
  const placed = await server.capability("office.slide.image.place", {
    id: deckId,
    slideId,
    expectedRevision: deckRev,
    data: preview.image.data,
    mediaType: preview.image.mediaType,
    alt: "Agent diagram",
  }, assistant.headers);
  assert.equal(placed.status, 200, JSON.stringify(placed.body));

  // Main presentation stays untouched; the image lives in the agent's worktree!
  const mainSnap = await snapshot<ISlideData>(deckId);
  const mainImages = Object.values(mainSnap.slides[slideId]?.elements ?? {}).filter((el) => el.type === "image");
  assert.equal(mainImages.length, 0, "main slide must remain unchanged");
  const worktrees = (await ok("office.worktree.list", { id: deckId })) as DocumentWorktree[];
  assert.equal(worktrees.length, 1);
  assert.equal(worktrees[0].state, "written");
});

scenario("B1 security: UnitEmbedded download, sign-url and upload fail closed across workspaces, trashed files, viewers and restricted agent grants", async (context, variables) => {
  const { server, ada, bob, ok, revision, baseUrl, enableIllustrations } = await workspace(context, variables);
  await enableIllustrations();

  // Create a second organization ("other") with its own admin user Eve.
  await server.organization("other", "Other Org");
  const eve = await server.person("eve", "admin", "other", 600_000);
  // Switch Eve's session explicitly to "other" organization.
  const switched = await server.call("PUT", "/workspace-api/session/workspace", { workspace: "other" }, eve);
  assert.equal(switched.status, 200, JSON.stringify(switched.body));

  const deckId = (await ok("office.document.create", {
    kind: "slide",
    name: "Private Slide Deck",
    slides: [{ layout: "title_and_body", title: "Confidential", body: "Internal plan" }],
  })).id as string;
  const deckRev = await revision(deckId);
  const deckView = await ok("office.slide.read", { id: deckId }) as { slides: { id: string }[] };
  const slideId = deckView.slides[0].id;

  const preview = await ok("office.slide.illustrate", { prompt: "Private architecture diagram", shape: "landscape" }) as { image: { data: string; mediaType: string } };
  const placed = await ok("office.slide.image.place", {
    id: deckId,
    slideId,
    expectedRevision: deckRev,
    data: preview.image.data,
    mediaType: preview.image.mediaType,
    alt: "Private diagram",
  }) as { element: { fileId: string } };
  const fileId = placed.element.fileId;
  assert.ok(fileId);

  // Baseline: Ada can sign-url and download her embedded image (and cache-control requires revalidation).
  const adaSign = await fetch(`${baseUrl}/universer-api/file/${fileId}/sign-url?unitID=${deckId}`, { headers: ada });
  assert.equal(adaSign.status, 200);
  const adaDownload = await fetch(`${baseUrl}/universer-api/file/${fileId}/download?unitID=${deckId}`, { headers: ada });
  assert.equal(adaDownload.status, 200);
  assert.match(adaDownload.headers.get("cache-control") ?? "", /max-age=0/);

  // 1. Cross-workspace user (Eve in "other") is refused on both download and sign-url (fails closed, not open!): her
  // organization has no such document, so it has no such picture either.
  const eveDownload = await fetch(`${baseUrl}/universer-api/file/${fileId}/download?unitID=${deckId}`, { headers: eve });
  assert.ok([403, 404].includes(eveDownload.status), String(eveDownload.status));
  const eveSign = await fetch(`${baseUrl}/universer-api/file/${fileId}/sign-url?unitID=${deckId}`, { headers: eve });
  assert.ok([403, 404].includes(eveSign.status), String(eveSign.status));
  // Without the presentation named, a picture's name is nobody's (a copy owns the same names).
  assert.equal((await fetch(`${baseUrl}/universer-api/file/${fileId}/sign-url`, { headers: ada })).status, 404);

  // 2. Restricted agent token (without drive.file read grant) gets 403 on download and sign-url.
  const restricted = await server.app("Restricted bot", ada, almostNothing);
  const botDownload = await fetch(`${baseUrl}/universer-api/file/${fileId}/download?unitID=${deckId}`, { headers: restricted.headers });
  assert.equal(botDownload.status, 403);
  const botSign = await fetch(`${baseUrl}/universer-api/file/${fileId}/sign-url?unitID=${deckId}`, { headers: restricted.headers });
  assert.equal(botSign.status, 403);

  // 3. Unauthorized UnitEmbedded upload: Bob (same workspace, no edit), Eve (other workspace) and restricted bot all get 403.
  const tryUpload = async (who: Headers, assign: string) => {
    const form = new FormData();
    form.set("file", new Blob([Buffer.from(preview.image.data, "base64")], { type: "image/png" }), "inject.png");
    // Materialize the small multipart body into one Buffer with Content-Length so undici does not race
    // writeIterable against an immediate 403 socket close on Linux (write EPIPE).
    const encoded = new Response(form);
    const body = Buffer.from(await encoded.arrayBuffer());
    const response = await fetch(`${baseUrl}/universer-api/stream/file/upload?source=${FileSource.UnitEmbedded}&assign=${encodeURIComponent(assign)}`, {
      method: "POST",
      headers: { ...who, "content-type": encoded.headers.get("content-type")!, connection: "close" },
      body,
    });
    await response.arrayBuffer();
    return response;
  };
  assert.equal((await tryUpload(bob, deckId)).status, 403);
  assert.equal((await tryUpload(eve, deckId)).status, 403);
  assert.equal((await tryUpload(restricted.headers, deckId)).status, 403);
  assert.equal((await tryUpload(ada, "nonexistent-unit-id")).status, 403);

  // Share read-only with Bob: Bob can download, but STILL cannot upload UnitEmbedded blobs to Ada's deck.
  await ok("drive.access.grant", { id: deckId, subject: { kind: "user", id: "bob" }, role: "viewer" });
  assert.equal((await fetch(`${baseUrl}/universer-api/file/${fileId}/download?unitID=${deckId}`, { headers: bob })).status, 200);
  assert.equal((await tryUpload(bob, deckId)).status, 403);

  // 4. After parent file is trashed, download and sign-url return 403 even for the owner!
  await ok("drive.file.trash", { id: deckId });
  const trashedDownload = await fetch(`${baseUrl}/universer-api/file/${fileId}/download?unitID=${deckId}`, { headers: ada });
  assert.equal(trashedDownload.status, 403);
  const trashedSign = await fetch(`${baseUrl}/universer-api/file/${fileId}/sign-url?unitID=${deckId}`, { headers: ada });
  assert.equal(trashedSign.status, 403);
});
