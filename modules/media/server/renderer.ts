import type { ErrorCode } from "@open-workspace/core/errors";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  PICTURE_ORDER, PICTURE_SOURCE_SIZE, pictureRoutes, type PictureOrder, type PictureRefusal, type PictureServiceRefusal,
} from "@open-workspace/media-contracts/pictures";
import type { ImageSize } from "@open-workspace/media-contracts/image";

/*
 * The picture renderer as the workspace asks it (decision 0103): the optional service that draws the covers draws an
 * image file's result too. It is sent a picture's bytes and how to draw them, and nothing that says whose they are.
 */

/** The most bytes of a source that are sent, and of a result that is taken: the renderer's own limit, and what a result of its largest size may be. */
export const MAX_SENT_BYTES = 100 * 1024 * 1024;
const MAX_DRAWN_BYTES = 256 * 1024 * 1024;
/** Longer than the renderer gives one picture and those before it in its line (services/covers/pictures.ts). */
const PATIENCE_MS = 280_000;

const refusals: Record<PictureRefusal, string> = {
  type: "This kind of picture cannot be edited. An image file is made from a PNG, JPEG, WebP, BMP, AVIF or TIFF picture.",
  heic: "This workspace has no reader for HEIC pictures. An administrator can add one to the covers service (WORKSPACE_PICTURES_HEIC_DECODER), or save the picture as JPEG or PNG first.",
  animated: "A moving picture cannot be edited: only its first frame would be kept.",
  pages: "A TIFF with several pages cannot be edited: only its first page would be kept.",
  large: "This picture has more pixels than the workspace edits.",
  decode: "The picture could not be read. It may be damaged, or written in a way that is not supported.",
  time: "Reading this picture took too long, so it was given up.",
  memory: "Reading this picture took more memory than the workspace gives one picture.",
};
/** A refusal that says the same each time, with its reason for the page, which words it in the person's language. */
export const pictureRefused = (reason: PictureRefusal, code: ErrorCode = "invalid_input") => new WorkspaceError(code, refusals[reason], { detail: { picture: reason } });

export const RENDERER_MISSING = "Drawing pictures needs the optional covers service. Start it and set WORKSPACE_COVERS_URL to its address.";
const unavailable = () => new WorkspaceError("unavailable", "The picture renderer is out of reach. Try again after it recovers.", { retryable: true });

export interface DrawnPicture { bytes: Buffer; source: ImageSize }
export interface PictureRenderer {
  readonly configured: boolean;
  draw(bytes: Uint8Array, order: PictureOrder, signal?: AbortSignal): Promise<DrawnPicture>;
}

async function bounded(reply: Response, limit: number) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of reply.body ?? []) {
    length += chunk.byteLength;
    if (length > limit) throw new WorkspaceError("invalid_input", "The picture is too large to be kept as a file. Make its frame smaller, or export it as jpg.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

/** The renderer at the covers service's address, which the office module has checked when it started (covers/client.ts). */
export function pictureRenderer(address: string | undefined): PictureRenderer {
  const base = address && (address.endsWith("/") ? address : address + "/");
  return {
    configured: Boolean(base),
    async draw(bytes, order, signal) {
      if (!base) throw new WorkspaceError("not_configured", RENDERER_MISSING);
      const limit = AbortSignal.timeout(PATIENCE_MS);
      try {
        const reply = await fetch(new URL(pictureRoutes.draw, base), {
          method: "POST", headers: { "content-type": "application/octet-stream", [PICTURE_ORDER]: JSON.stringify(order) },
          body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), redirect: "error", signal: signal ? AbortSignal.any([signal, limit]) : limit,
        });
        if (reply.ok && reply.headers.get("content-type") === order.type) {
          const [width, height] = (reply.headers.get(PICTURE_SOURCE_SIZE) ?? "").split(",").map(Number);
          if (!(width >= 1) || !(height >= 1)) throw unavailable();
          return { bytes: await bounded(reply, MAX_DRAWN_BYTES), source: { width, height } };
        }
        const said = reply.status === 422 ? (await reply.json().catch(() => undefined) as PictureServiceRefusal | undefined)?.reason : undefined;
        if (!reply.bodyUsed) await reply.body?.cancel();
        // A reader of HEIC is for the service's operator to add (decision 0103, point 4), so it is missing rather than refused.
        if (said && Object.hasOwn(refusals, said)) throw pictureRefused(said, said === "heic" ? "not_configured" : undefined);
        if (reply.status === 413) throw pictureRefused("large");
        // A covers service from before it drew pictures answers as for any address it does not know.
        if (reply.status === 404) throw new WorkspaceError("not_configured", "The covers service at WORKSPACE_COVERS_URL does not draw pictures yet. Update it to this release.");
        if (reply.status === 429) {
          const after = Number(reply.headers.get("retry-after"));
          throw new WorkspaceError("rate_limited", "The picture renderer is busy.", { retryable: true, retryAfter: Number.isSafeInteger(after) && after > 0 ? after : 2 });
        }
        throw unavailable();
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw error instanceof WorkspaceError ? error : unavailable();
      }
    },
  };
}
