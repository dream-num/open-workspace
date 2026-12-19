import assert from "node:assert/strict";
import { test } from "node:test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { UNIVER_LICENSE } from "@open-workspace/core/license";
import { defaultPictureLimits } from "./pictures.ts";
import { serveCovers } from "./server.ts";

test("reports a missing render page independently of the workspace", async (context) => {
  const service = serveCovers({ pageRoot: "/nonexistent/workspace-render-page" });
  context.after(() => service.close());
  const ready = await service.inject("/health/ready");
  assert.equal(ready.statusCode, 503);
  assert.deepEqual(ready.json(), { ready: false, reason: "page" });
});

test("renders a saved spreadsheet with the separate Chromium service", {
  skip: !process.env.WORKSPACE_RENDER_PAGE,
}, async (context) => {
  const service = serveCovers({ pageRoot: process.env.WORKSPACE_RENDER_PAGE!, license: UNIVER_LICENSE });
  context.after(() => service.close());
  assert.deepEqual((await service.inject("/health/ready")).json(), { ready: true });
  const sheet = { id: "sheet-one", name: "Budget", rowCount: 50, columnCount: 20, cellData: { 0: { 0: { v: "Travel", t: 1 } } } };
  const book = {
    id: "book", name: "Budget", locale: "enUS", appVersion: "1.5.2", styles: {}, resources: [],
    sheetOrder: [sheet.id], sheets: { [sheet.id]: sheet },
  };
  const printed = await service.inject({ method: "POST", url: "/print/sheet", payload: book });
  assert.equal(printed.statusCode, 200, printed.statusCode === 200 ? undefined : printed.body);
  assert.equal(printed.headers["content-type"], "application/pdf");
  assert.equal(printed.headers["cache-control"], "no-store");
  assert.equal(printed.rawPayload.subarray(0, 5).toString(), "%PDF-");
  assert.equal((await service.inject({ method: "POST", url: "/print/base", payload: book })).statusCode, 404);
  const image = await service.inject({ method: "POST", url: "/cover/sheet", payload: book });
  assert.equal(image.statusCode, 200, image.statusCode === 200 ? undefined : image.body);
  assert.equal(image.headers["content-type"], "image/png");
  assert.deepEqual([...image.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  // Sheets render at 1.5x HiDPI (~960x720) so cells stay razor sharp on Retina cards.
  assert.ok(image.rawPayload.readUInt32BE(16) >= 960 && image.rawPayload.readUInt32BE(20) >= 720);
  const dashboard = { ...sheet, defaultColumnWidth: 106, mergeData: [{ startRow: 0, endRow: 0, startColumn: 0, endColumn: 7 }] };
  const full = await service.inject({ method: "POST", url: "/cover/sheet", payload: {
    id: "dashboard", name: "Dashboard", locale: "en-US", styles: {}, resources: [],
    sheetOrder: [sheet.id], sheets: { [sheet.id]: dashboard },
  } });
  assert.equal(full.statusCode, 200);
  assert.ok(full.rawPayload.readUInt32BE(16) >= 8 * 106 * 1.5, "the eighth column under the title is visible");
});

test("a slide stays visible after printing to PDF and reopening the result", {
  skip: !process.env.WORKSPACE_RENDER_PAGE,
}, async (context) => {
  const service = serveCovers({ pageRoot: process.env.WORKSPACE_RENDER_PAGE!, license: UNIVER_LICENSE });
  context.after(() => service.close());
  const title = {
    id: "title", type: "placeholder", placeholder: { id: "ph-title", type: "title" },
    transform: { left: 48, top: 32, width: 864, height: 76, rotation: 0 }, text: "Quarterly results",
  };
  const page = { id: "one", name: "Results", pageType: "slide", elementOrder: [title.id], elements: { title } };
  const printed = await service.inject({ method: "POST", url: "/print/slide", payload: {
    id: "deck", name: "Report", locale: "enUS", appVersion: "1.7.0", defaultPageSize: { width: 960, height: 540 },
    slideOrder: [page.id], activeSlideId: page.id, slides: { one: page }, resources: [],
  } });
  assert.equal(printed.statusCode, 200);
  const cover = await service.inject({ method: "POST", url: "/cover/pdf",
    headers: { "content-type": "application/pdf", accept: "image/png" }, payload: printed.rawPayload });
  assert.equal(cover.statusCode, 200);
  const image = await loadImage(cover.rawPayload);
  const canvas = createCanvas(image.width, image.height).getContext("2d");
  canvas.drawImage(image, 0, 0);
  const pixels = canvas.getImageData(48, 32, 864, 76).data;
  assert.ok(pixels.some((value, index) => index % 4 === 0 && value < 128), "the title should be visible");
});

/** Minimal valid single-page PDF with visible text, so the PDF cover test needs no external fixture. */
function samplePdf(text: string): Buffer {
  const stream = `BT /F1 28 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "ascii"));
    out += obj;
  }
  const xref = Buffer.byteLength(out, "ascii");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "ascii");
}

test("renders page 1 of a PDF and refuses invalid PDF bytes with 422", {
  skip: !process.env.WORKSPACE_RENDER_PAGE && !process.env.UNIVER_RENDER_BROWSER,
}, async (context) => {
  const service = serveCovers({ pageRoot: process.env.WORKSPACE_RENDER_PAGE ?? "/nonexistent", license: UNIVER_LICENSE });
  context.after(() => service.close());
  const image = await service.inject({
    method: "POST",
    url: "/cover/pdf",
    headers: { "content-type": "application/pdf" },
    payload: samplePdf("Quarterly PDF Cover"),
  });
  assert.equal(image.statusCode, 200, image.statusCode === 200 ? undefined : image.body);
  assert.equal(image.headers["content-type"], "image/png");
  assert.deepEqual([...image.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(image.rawPayload.readUInt32BE(16) >= 640 && image.rawPayload.readUInt32BE(20) >= 640);

  // When Accept prefers image/webp, PDF covers return crisp 960px WebP directly.
  const webp = await service.inject({
    method: "POST",
    url: "/cover/pdf",
    headers: { "content-type": "application/pdf", accept: "image/webp, image/png;q=0.9" },
    payload: samplePdf("Quarterly PDF Cover"),
  });
  assert.equal(webp.statusCode, 200, webp.statusCode === 200 ? undefined : webp.body);
  assert.equal(webp.headers["content-type"], "image/webp");
  assert.equal(webp.rawPayload.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(webp.rawPayload.subarray(8, 12).toString("ascii"), "WEBP");
  assert.ok(webp.rawPayload.byteLength < image.rawPayload.byteLength, "WebP should be smaller than PNG");

  const bad = await service.inject({
    method: "POST",
    url: "/cover/pdf",
    headers: { "content-type": "application/pdf" },
    payload: Buffer.from("not a pdf at all"),
  });
  assert.equal(bad.statusCode, 422);
});

test("captures the saved Site home and stylesheet with scripts disabled", {
  skip: !process.env.WORKSPACE_RENDER_PAGE,
}, async (context) => {
  const service = serveCovers({ pageRoot: process.env.WORKSPACE_RENDER_PAGE! });
  context.after(() => service.close());
  const draw = async (title: string, css: string, script = "") => {
    const files = [
      { path: "index.html", type: "text/html", content: '<link rel="stylesheet" href="style.css"><h1>' + title + "</h1>" + script },
      { path: "style.css", type: "text/css", content: css },
    ].map(file => ({ ...file, content: Buffer.from(file.content).toString("base64") }));
    const reply = await service.inject({ method: "POST", url: "/cover/site", payload: { files } });
    assert.equal(reply.statusCode, 200, reply.statusCode === 200 ? undefined : reply.body);
    assert.equal(reply.headers["content-type"], "image/webp");
    assert.equal(reply.rawPayload.toString("ascii", 8, 12), "WEBP");
    return reply.rawPayload;
  };
  const before = await draw("First edition", "body { background: blue }");
  assert.deepEqual(await draw("First edition", "body { background: blue }", "<script>document.body.remove()</script>"), before);
  assert.notDeepEqual(await draw("First edition", "body { background: green }"), before);
  assert.notDeepEqual(await draw("Second edition", "body { background: blue }"), before);
});

test("wide API headers use the deployment's picture limits", async (context) => {
  const banner = createCanvas(1600, 400);
  const ctx = banner.getContext("2d");
  ctx.fillStyle = "#00897b";
  ctx.fillRect(0, 0, banner.width, banner.height);
  const headerImageData = banner.toDataURL("image/png");
  assert.ok(headerImageData.length < 512 * 1024);
  const draw = async (maxSide: number, data?: string) => {
    const service = serveCovers({ pageRoot: "/nonexistent/form-cover-page", pictures: { ...defaultPictureLimits, maxSide } });
    context.after(() => service.close());
    const result = await service.inject({ method: "POST", url: "/cover/form", payload: {
      title: "Registration", accentColor: "#673ab7", backgroundColor: "#f0ebf8", questions: [], headerImageData: data,
    } });
    assert.equal(result.statusCode, 200);
    return result.rawPayload;
  };
  const plain = await draw(1600);
  assert.notDeepEqual(await draw(1600, headerImageData), plain);
  assert.deepEqual(await draw(1599, headerImageData), plain);
});

test("draws Form WebP covers without a render page or Chromium", async (context) => {
  const service = serveCovers({ pageRoot: "/nonexistent/form-cover-page" });
  context.after(() => service.close());
  const draw = (title: string, header = {}) => service.inject({ method: "POST", url: "/cover/form", payload: {
    title: "Equipment request", accentColor: "#673ab7", backgroundColor: "#f0ebf8",
    questions: [{ type: "short_answer", title, required: true }],
    ...header,
  } });
  assert.equal((await service.inject("/health/ready")).statusCode, 503);
  const first = await draw("Contact");
  const updated = await draw("Department and contact");
  assert.equal(first.statusCode, 200);
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.headers["content-type"], "image/webp");
  assert.equal(updated.rawPayload.toString("ascii", 8, 12), "WEBP");
  assert.notDeepEqual(first.rawPayload, updated.rawPayload);
  assert.deepEqual(updated.rawPayload, (await draw("Department and contact")).rawPayload);
  const registration = await draw("Contact", { headerArtwork: "event-registration" });
  const wedding = await draw("Contact", { headerArtwork: "wedding-rsvp" });
  assert.equal(registration.statusCode, 200);
  assert.equal(wedding.statusCode, 200);
  assert.notDeepEqual(registration.rawPayload, first.rawPayload);
  assert.notDeepEqual(registration.rawPayload, wedding.rawPayload);
  assert.deepEqual((await draw("Contact", { headerArtwork: "missing" })).rawPayload, first.rawPayload);
  assert.equal((await draw("Contact", { headerArtwork: "../invalid" })).statusCode, 400);
  assert.deepEqual((await draw("Contact", { headerImageUrl: "https://example.org/header" })).rawPayload, first.rawPayload);
  const picture = createCanvas(300, 100);
  const ctx = picture.getContext("2d");
  ctx.fillStyle = "#ff0000";
  ctx.fillRect(0, 0, 300, 100);
  const custom = await draw("Contact", { headerImageData: picture.toDataURL("image/png") });
  assert.equal(custom.statusCode, 200);
  const image = await loadImage(custom.rawPayload);
  assert.deepEqual([image.width, image.height], [960, 720]);
  ctx.drawImage(image, 0, 0, 300, 100);
  const [red, green, blue] = ctx.getImageData(150, 15, 1, 1).data;
  assert.ok(red > 240 && green < 15 && blue < 15);
  const portrait = createCanvas(120, 240);
  const bands = portrait.getContext("2d");
  bands.fillStyle = "#ff0000";
  bands.fillRect(0, 0, 120, 120);
  bands.fillStyle = "#0000ff";
  bands.fillRect(0, 120, 120, 120);
  const headerImageData = portrait.toDataURL("image/png");
  const positioned = (y: number) => draw("Contact", { headerImageData, headerPosition: { x: 50, y } });
  for (const y of [0, 100]) {
    const result = await positioned(y);
    assert.equal(result.statusCode, 200);
    ctx.drawImage(await loadImage(result.rawPayload), 0, 0, 300, 100);
    const [r, , b] = ctx.getImageData(150, 15, 1, 1).data;
    assert.ok(y === 0 ? r > 240 && b < 15 : b > 240 && r < 15);
  }
  assert.equal((await positioned(101)).statusCode, 400);
  assert.deepEqual((await draw("Contact", { headerImageData: "data:image/png;base64,AAAA" })).rawPayload, first.rawPayload);
});
