import { expect, test } from "@playwright/test";
import { deflateSync } from "node:zlib";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP65 — Supplementary Requirement W browser E2E suite:
 *   1. Admin › Apps › AI disclosure page loads regime, policy form, file inspector, and privacy-safe audit log,
 *      allows style customization, and persists changes across reload.
 *   2. Uploading a C2PA + GB 45438 marked PNG into Drive displays "Contains AI-generated content" on the
 *      Drive file row/card and inside the file preview bar, and inspects cleanly in Admin › AI disclosure.
 *   3. Personal own-view badge preference toggle saves cleanly in My AI Learning.
 */

test.beforeEach(startEmpty);

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    c ^= data[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false);
  return out;
}

function makeC2paPng(): Uint8Array {
  const width = 64;
  const height = 48;
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width, false);
  v.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * stride + 1 + x * 4;
      raw[p] = 100;
      raw[p + 1] = 160;
      raw[p + 2] = 230;
      raw[p + 3] = 255;
    }
  }
  const aigcJson = JSON.stringify({
    Label: "1",
    ContentProducer: "OW-E2E-TEST",
    ProduceID: "e2e-prod-1",
    ReservedCode1: "office.slide.illustrate",
    ContentPropagator: "OW-E2E-TEST",
    PropagateID: "e2e-prop-1",
    ReservedCode2: "Open Workspace",
  });
  const textPayload = Buffer.concat([Buffer.from("AIGC\0", "latin1"), Buffer.from(aigcJson, "utf8")]);
  const c2paJsonBytes = Buffer.from(JSON.stringify({
    claim_generator: "Open Workspace",
    assertions: [{ label: "c2pa.actions", data: { actions: [{ action: "c2pa.created", digitalSourceType: "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia" }] } }],
    modelUse: "office.slide.illustrate",
    generatedAt: "2026-12-07T06:00:00.000Z",
    humanEdited: false,
  }), "utf8");
  const bmffBox = (type: string, body: Buffer) => {
    const out = Buffer.alloc(8 + body.length);
    out.writeUInt32BE(out.length, 0);
    out.write(type, 4, 4, "latin1");
    body.copy(out, 8);
    return out;
  };
  const c2paUuid = Buffer.from([0x63, 0x32, 0x70, 0x61, 0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);
  const jumdBody = Buffer.concat([c2paUuid, Buffer.from([0x03]), Buffer.from("c2pa\0", "latin1")]);
  const c2paPayload = bmffBox("jumb", Buffer.concat([bmffBox("jumd", jumdBody), bmffBox("json", c2paJsonBytes)]));
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("caBX", new Uint8Array(c2paPayload)),
    pngChunk("tEXt", new Uint8Array(textPayload)),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

test("Admin AI disclosure page configures label style, inspects an uploaded C2PA image, and Drive displays Contains AI-generated content", async ({ page, request }) => {
  // 1. Upload a C2PA + GB 45438 PNG directly via Drive HTTP API.
  const pngBytes = makeC2paPng();
  const created = await request.post(`${SERVER}/workspace-api/files`, {
    data: { kind: "upload", name: "ai-banner.png", parentId: null, mediaType: "image/png", size: pngBytes.byteLength },
  });
  expect(created.status()).toBe(201);
  const { id: fileId } = (await created.json()) as { id: string };

  const put = await request.put(`${SERVER}/workspace-api/files/${fileId}/bytes`, {
    headers: { "Content-Type": "application/octet-stream" },
    data: Buffer.from(pngBytes),
  });
  expect(put.status()).toBe(200);

  // 2. Open Drive and verify the "Contains AI-generated content" badge appears on the file and in Preview.
  await page.goto("/#/drive");
  const badge = page.getByTestId("drive-ai-disclosure-badge").first();
  await expect(badge).toBeVisible();
  await expect(badge).toContainText("Contains AI-generated content");

  await page.goto(`/#/file/${fileId}`);
  const previewBadge = page.getByTestId("drive-preview-ai-badge");
  await expect(previewBadge).toBeVisible();
  await expect(previewBadge).toContainText("Contains AI-generated content");

  // 3. Open Admin › Apps › AI disclosure page and verify regime card, style customization, and inspector.
  await page.goto("/#/admin/p/models.disclosure");
  await expect(page.getByTestId("ai-disclosure-page")).toBeVisible();
  await expect(page.getByTestId("ai-disclosure-regime-card")).toBeVisible();
  await expect(page.getByTestId("ai-disclosure-policy-form")).toBeVisible();

  await page.getByTestId("ai-disclosure-style-media").selectOption("caption");
  await page.getByTestId("ai-disclosure-label-media").fill("AI Illustration");
  await page.getByTestId("ai-disclosure-provider-code").fill("OW-ORG-2026");
  await page.getByTestId("ai-disclosure-save").click();
  await expect(page.getByTestId("ai-disclosure-notice")).toContainText("AI disclosure policy saved.");

  // Reload and confirm persistence.
  await page.reload();
  await expect(page.getByTestId("ai-disclosure-style-media")).toHaveValue("caption");
  await expect(page.getByTestId("ai-disclosure-label-media")).toHaveValue("AI Illustration");
  await expect(page.getByTestId("ai-disclosure-provider-code")).toHaveValue("OW-ORG-2026");

  // Inspect the uploaded Drive file ID from Admin inspector.
  await page.getByTestId("ai-disclosure-inspect-id").fill(fileId);
  await page.getByTestId("ai-disclosure-inspect-btn").click();
  const inspectResult = page.getByTestId("ai-disclosure-inspect-result");
  await expect(inspectResult).toBeVisible();
  await expect(inspectResult).toContainText("Contains AI-generated content");
  await expect(inspectResult).toContainText("c2pa");
  await expect(inspectResult).toContainText("gb45438");

  // Audit table shows the uploaded file record without any userId column.
  const auditSection = page.getByTestId("ai-disclosure-audit");
  await expect(auditSection).toContainText("office.slide.illustrate");
  await expect(auditSection).toContainText("individual user IDs and names are never stored");
});

test("Personal own-view AI badge preference toggles cleanly without affecting organization policy", async ({ page, request }) => {
  // Ensure clean starting preference state even across reused testing DBs.
  const resetPref = await request.post(`${SERVER}/workspace-api/capabilities/models.disclosure.preferences.set`, {
    data: { hideBadgesOwnView: false },
  });
  expect(resetPref.status()).toBe(200);

  await page.goto("/#/my-learning");
  const card = page.getByTestId("ai-disclosure-own-view-card");
  await expect(card).toBeVisible();
  const checkbox = page.getByTestId("ai-disclosure-hide-own-view");
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  await expect(checkbox).toBeChecked();

  await page.reload();
  await expect(page.getByTestId("ai-disclosure-hide-own-view")).toBeChecked();

  await page.getByTestId("ai-disclosure-hide-own-view").uncheck();
  await expect(page.getByTestId("ai-disclosure-hide-own-view")).not.toBeChecked();
  await page.reload();
  await expect(page.getByTestId("ai-disclosure-hide-own-view")).not.toBeChecked();
});
