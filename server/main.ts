// The local server of the workspace. It assembles the Univer Server SDK the way the official exchange example
// does (dream-num/univer-collaboration-examples, examples/exchange): a collaboration Service, a File Service that
// keeps uploads and export results, and an Exchange Service that converts Office and PDF files in this process.
// The browser reaches it through the routes under /universer-api, which Vite proxies in development.
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import express from "express";
import { UniverInstanceType } from "@univerjs/core";
import { migrateSQLiteCore, SQLiteDatabaseAdapter } from "@univerjs-pro/collaboration-database-sqlite";
import { UniverCollabEndpoint } from "@univerjs-pro/collaboration-endpoint";
import { UniverExchangeEndpoint } from "@univerjs-pro/collaboration-exchange-endpoint";
import { UniverExchangeService } from "@univerjs-pro/collaboration-exchange-service";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import { SQLiteFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-sqlite";
import { UniverFileEndpoint } from "@univerjs-pro/collaboration-file-endpoint";
import { UniverFileService } from "@univerjs-pro/collaboration-file-service";
import { UniverCollabService } from "@univerjs-pro/collaboration-service";
import { createNodeTransport } from "@univerjs-pro/collaboration-transport-node";
import { ExchangeFormat, exportToBuffer, getExportQuota } from "@univerjs-pro/exchange-node";
// Registers PDF conversion; without it PDF tasks fail with UNSUPPORTED_FORMAT.
import "@univerjs-pro/exchange-node/pdf";
import { coverKinds, createCoverRenderer, isContentError, type CoverKind } from "./covers.ts";

// One person uses a local workspace. Accounts replace this fixed user when sharing is added.
const USER_ID = "local-user";
const directory = resolve(process.env.WORKSPACE_DATA ?? ".data");
const filename = resolve(directory, "collaboration.sqlite");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3010);

await mkdir(directory, { recursive: true });
// A database written by an older SDK is migrated in place; the SDK backs it up first.
if (existsSync(filename)) await migrateSQLiteCore({ filename });

const database = new SQLiteDatabaseAdapter({ filename });
const service = new UniverCollabService({ dbAdapter: database });
const fileService = new UniverFileService({
  database: new SQLiteFileDatabaseAdapter({ filename }),
  blobStore: new LocalFileBlobStore({ directory: resolve(directory, "files") }),
});
const exchangeService = new UniverExchangeService({ collabService: service, fileService });
const transport = createNodeTransport();
// Covers are drawn by Univer's render page (pnpm build:render) in a headless browser. The browser license keeps
// the watermark off them; it is passed to the page at start and never written into the built files.
const covers = createCoverRenderer({
  pageRoot: process.env.WORKSPACE_RENDER_PAGE ?? resolve(import.meta.dirname, "../dist-render"),
  license: process.env.VITE_UNIVER_LICENSE?.trim() || undefined,
});

transport.use(async (context, next) => {
  context.userID = USER_ID;
  await next();
});
transport.register(new UniverCollabEndpoint(service));
// Exchange stores its source files and results through File: register File first.
transport.register(new UniverFileEndpoint(fileService));
transport.register(new UniverExchangeEndpoint(exchangeService));

const app = express();
// The editors ask this before they offer import and export. The license itself never leaves the server.
app.get("/workspace-api/server", async (_request, response) => {
  const licensed = Boolean(process.env.UNIVER_LICENSE?.trim() && process.env.UNIVER_LICENSE_KEY?.trim());
  const quota = await getExportQuota().catch(() => undefined);
  response.setHeader("Cache-Control", "no-store");
  response.json({ ok: true, licensed, exportQuota: quota ?? null, covers: await covers.status() });
});

// Draws the cover of one file from its snapshot and answers with a PNG. The browser asks for one after a file
// was edited and left, and for files whose cover is missing or older than their content.
app.post("/workspace-api/cover/:kind", express.json({ limit: "64mb" }), async (request, response) => {
  const kind = request.params.kind as CoverKind;
  if (!coverKinds.includes(kind)) return void response.status(404).json({ message: `No covers for ${kind} files.` });
  try {
    const image = await covers.render(kind, request.body);
    // The part of the picture that is the cover, when the renderer could only draw more than that.
    if (image.crop) response.setHeader("X-Cover-Crop", [image.crop.left, image.crop.top, image.crop.width, image.crop.height].join(","));
    response.type("image/png").send(Buffer.from(image.bytes));
  } catch (error) {
    // 422: this content cannot be drawn, so asking again is pointless. 503: the renderer had trouble (it timed
    // out or lost its browser) and the next request starts a fresh one.
    response.status(isContentError(error) ? 422 : 503).json({ message: error instanceof Error ? error.message : String(error) });
  }
});

// The Exchange Service does not accept boards yet, so this one conversion calls exchange-node itself:
// the board's active page becomes one editable slide. It counts against the same export quota.
app.post("/workspace-api/export/board", express.json({ limit: "64mb" }), async (request, response) => {
  try {
    const pptx = await exportToBuffer(request.body, { type: UniverInstanceType.UNIVER_BOARD, format: ExchangeFormat.PPTX });
    response.type("application/vnd.openxmlformats-officedocument.presentationml.presentation").send(Buffer.from(pptx));
  } catch (error) {
    response.status(422).json({ message: error instanceof Error ? error.message : String(error) });
  }
});

const server = createServer(app);
transport.attach(server);
// Without this a busy port ends in a stack trace. The usual cause is a second start while one is running.
server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(error.code === "EADDRINUSE"
    ? `Workspace server did not start: ${host}:${port} is in use. If a workspace server is already running (pnpm dev starts one), nothing more is needed; otherwise free the port or set PORT.`
    : `Workspace server did not start: ${error.message}`);
  process.exit(1);
});
server.listen(port, host, async () => {
  console.info(`Workspace server is running at http://${host}:${port}; data in ${directory}`);
  // `pnpm dev` waits for this before it starts the page.
  process.send?.("ready");
  const { ready, reason } = await covers.status();
  if (!ready) console.info(reason === "page" ? "File covers are off: run `pnpm build:render` once to build the render page."
    : "File covers are off: no Chrome, Chromium or Edge was found. Set UNIVER_RENDER_BROWSER to a browser executable.");
});

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    server.close();
    await covers.close();
    // Disposed in reverse order of assembly, as the Server SDK asks.
    await transport.dispose();
    await service.dispose();
    await database.dispose();
    process.exit(0);
  });
}
