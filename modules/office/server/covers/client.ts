import { COVER_CROP, coverServiceRoutes, type CoverUnit, type ModuleStatus } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";

const unavailable = () => new WorkspaceError("unavailable", "The cover service is unavailable. Try again after it recovers.");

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

export interface RenderedCover {
  bytes: Buffer;
  crop?: string;
}

export interface CoverClient {
  status(): Promise<ModuleStatus["covers"]>;
  render(unit: CoverUnit, content: Record<string, unknown>): Promise<RenderedCover>;
  renderPdf(bytes: Uint8Array): Promise<RenderedCover>;
}

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function readPngReply(reply: Response): Promise<RenderedCover> {
  if (!reply.ok || reply.headers.get("content-type")?.split(";")[0] !== "image/png") {
    await reply.body?.cancel();
    if (reply.status === 422) throw new WorkspaceError("invalid_input", "This document cannot be drawn as a cover.");
    throw unavailable();
  }
  const bytes = await readBounded(reply, 50 * 1024 * 1024);
  if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) throw unavailable();
  const crop = reply.headers.get(COVER_CROP);
  return { bytes, crop: crop && /^\d+,\d+,[1-9]\d*,[1-9]\d*$/.test(crop) ? crop : undefined };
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
  async function render(unit: CoverUnit, content: Record<string, unknown>): Promise<RenderedCover> {
    if (!base) throw new WorkspaceError("not_configured", "Set WORKSPACE_COVERS_URL to enable file covers.");
    const reply = await fetch(new URL(coverServiceRoutes.render(unit), base), {
      method: "POST", headers: { "content-type": "application/json", accept: "image/png" }, body: JSON.stringify(content),
      redirect: "error", signal: AbortSignal.timeout(32_000),
    }).catch(() => { throw unavailable(); });
    return readPngReply(reply);
  }
  async function renderPdf(bytes: Uint8Array): Promise<RenderedCover> {
    if (!base) throw new WorkspaceError("not_configured", "Set WORKSPACE_COVERS_URL to enable file covers.");
    const reply = await fetch(new URL(coverServiceRoutes.renderPdf, base), {
      method: "POST",
      headers: { "content-type": "application/pdf", accept: "image/png" },
      body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      redirect: "error",
      signal: AbortSignal.timeout(32_000),
    }).catch(() => { throw unavailable(); });
    return readPngReply(reply);
  }
  return { status, render, renderPdf };
}
