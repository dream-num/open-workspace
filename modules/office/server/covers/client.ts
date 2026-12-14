import { COVER_CROP, coverServiceRoutes, type FormCoverContent, type CoverUnit, type PrintableUnit, type ModuleStatus } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";

const unavailable = () => new WorkspaceError("unavailable", "The cover service is unavailable. Try again after it recovers.");

export type CoverImageType = "image/png" | "image/webp";

export interface RenderedCover {
  bytes: Buffer;
  contentType: CoverImageType;
  crop?: string;
}

export interface CoverClient {
  status(): Promise<ModuleStatus["covers"]>;
  render(unit: CoverUnit | "site" | "form", content: Record<string, unknown> | FormCoverContent): Promise<RenderedCover>;
  printPdf(unit: PrintableUnit, snapshot: unknown): Promise<Buffer>;
  renderPdf(bytes: Uint8Array, options?: { preferWebp?: boolean }): Promise<RenderedCover>;
}

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const RIFF_MAGIC = Buffer.from("RIFF", "ascii");
const WEBP_MAGIC = Buffer.from("WEBP", "ascii");

function isValidImage(bytes: Buffer, contentType: CoverImageType): boolean {
  if (contentType === "image/png") {
    return bytes.byteLength >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC);
  }
  return bytes.byteLength >= 12
    && bytes.subarray(0, 4).equals(RIFF_MAGIC)
    && bytes.subarray(8, 12).equals(WEBP_MAGIC);
}

// The renderer accepts at most 12 million pixels. Allow four bytes per pixel and PNG overhead.
async function readBounded(reply: Response, limit: number) {
  const reader = reply.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); throw unavailable(); }
      chunks.push(value);
    }
  } catch { throw unavailable(); }
  finally { reader.releaseLock(); }
}

async function readImageReply(reply: Response): Promise<RenderedCover> {
  const rawType = reply.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const contentType: CoverImageType | undefined = rawType === "image/png" || rawType === "image/webp" ? rawType : undefined;
  if (!reply.ok || !contentType) {
    await reply.body?.cancel();
    if (reply.status === 422) throw new WorkspaceError("invalid_input", "This document cannot be drawn as a cover.");
    if (reply.status === 429) {
      const parsed = Number(reply.headers.get("retry-after"));
      const retryAfter = Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : undefined;
      throw new WorkspaceError("rate_limited", "The cover renderer is busy.", {
        retryable: true,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      });
    }
    throw unavailable();
  }
  const bytes = await readBounded(reply, 50 * 1024 * 1024);
  if (!isValidImage(bytes, contentType)) throw unavailable();
  const crop = reply.headers.get(COVER_CROP);
  return { bytes, contentType, crop: crop && /^\d+,\d+,[1-9]\d*,[1-9]\d*$/.test(crop) ? crop : undefined };
}

/** The workspace sends only the submitted snapshot or PDF bytes to the deployment's configured renderer. */
export function coverClient(address?: string): CoverClient {
  let base: URL | undefined;
  if (address) {
    base = new URL(address);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error("WORKSPACE_COVERS_URL must be an HTTP or HTTPS service address without credentials, query or fragment.");
    }
    if (!base.pathname.endsWith("/")) base.pathname += "/";
  }
  async function status(): Promise<ModuleStatus["covers"]> {
    if (!base) return { ready: false, reason: "unconfigured" };
    try {
      const reply = await fetch(new URL(coverServiceRoutes.ready, base), { signal: AbortSignal.timeout(1500), redirect: "error" });
      const result = JSON.parse((await readBounded(reply, 4096)).toString("utf8"));
      if (reply.ok && result.ready === true) return { ready: true };
      if (reply.status === 503 && result.ready === false && (result.reason === "browser" || result.reason === "page")) {
        return { ready: false, reason: result.reason };
      }
    } catch { /* A stopped renderer leaves the rest of the workspace available. */ }
    return { ready: false, reason: "unavailable" };
  }
  async function render(unit: CoverUnit | "site" | "form", content: Record<string, unknown> | FormCoverContent): Promise<RenderedCover> {
    if (!base) throw new WorkspaceError("not_configured", "Set WORKSPACE_COVERS_URL to enable file covers.");
    const reply = await fetch(new URL(coverServiceRoutes.render(unit), base), {
      method: "POST", headers: { "content-type": "application/json", accept: unit === "site" || unit === "form" ? "image/webp" : "image/png" }, body: JSON.stringify(content),
      redirect: "error", signal: AbortSignal.timeout(32_000),
    }).catch(() => { throw unavailable(); });
    return readImageReply(reply);
  }
  async function renderPdf(bytes: Uint8Array, options?: { preferWebp?: boolean }): Promise<RenderedCover> {
    if (!base) throw new WorkspaceError("not_configured", "Set WORKSPACE_COVERS_URL to enable file covers.");
    const accept = options?.preferWebp === false ? "image/png" : "image/webp, image/png;q=0.9";
    const reply = await fetch(new URL(coverServiceRoutes.renderPdf, base), {
      method: "POST",
      headers: { "content-type": "application/pdf", accept },
      body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      redirect: "error",
      signal: AbortSignal.timeout(32_000),
    }).catch(() => { throw unavailable(); });
    return readImageReply(reply);
  }
  async function printPdf(unit: PrintableUnit, snapshot: unknown): Promise<Buffer> {
    if (!base) throw new WorkspaceError("not_configured", "Set WORKSPACE_COVERS_URL to a renderer with PDF printing enabled.");
    const reply = await fetch(new URL(coverServiceRoutes.printPdf(unit), base), {
      method: "POST", headers: { "content-type": "application/json", accept: "application/pdf" },
      body: JSON.stringify(snapshot), redirect: "error", signal: AbortSignal.timeout(125_000),
    }).catch(() => { throw unavailable(); });
    if (!reply.ok || reply.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/pdf") {
      await reply.body?.cancel();
      if (reply.status === 404) throw new WorkspaceError("not_configured", "Upgrade the cover service to enable PDF printing.");
      if (reply.status === 413 || reply.status === 422) throw new WorkspaceError("invalid_input", "This document cannot be printed within the PDF renderer's limits.");
      if (reply.status === 429) throw new WorkspaceError("rate_limited", "The PDF renderer is busy.", { retryable: true, retryAfter: 1 });
      throw unavailable();
    }
    const bytes = await readBounded(reply, 50 * 1024 * 1024);
    if (bytes.toString("ascii", 0, 5) !== "%PDF-" || !bytes.subarray(-1024).includes("%%EOF")) throw unavailable();
    return bytes;
  }
  return { status, render, renderPdf, printPdf };
}
