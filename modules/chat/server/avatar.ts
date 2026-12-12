import { createHash } from "node:crypto";
import {
  CHAT_CONVERSATION_AVATAR_KEY,
  CHAT_CONVERSATION_AVATAR_MAX_BYTES,
  CHAT_CONVERSATION_AVATARS,
} from "@open-workspace/chat-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { sanitizePreviewImage } from "./link-preview.ts";

/*
 * Conversation cover avatar storage & serving for group conversations and spaces:
 * - Accepts PNG, JPEG, or WebP images up to 2 MB (never SVG/HTML/GIF); strips metadata via `sanitizePreviewImage`.
 * - Stores bytes in `BLOB_STORAGE` area `chat-avatars` under a workspace + conversation scoped content-addressed key
 *   so replacing or clearing a cover safely deletes the previous blob with zero cross-conversation coupling.
 * - Serves images only through an authenticated route that checks active conversation membership or discoverable
 *   space visibility in the caller's workspace, with strict `nosniff`, `sandbox` CSP, and `same-origin` CORP headers.
 */

export const CHAT_AVATARS_AREA = "chat-avatars";

const AVATAR_MEDIA_TYPES: Record<"png" | "jpg" | "webp", string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
};

export interface ConversationAvatarStore {
  /** Validates, sanitizes, and stores a base64-encoded raster cover image; returns its content-addressed key. */
  put(workspace: string, conversation: string, base64Content: string): Promise<{ avatarKey: string; mediaType: string; size: number }>;
  /** Reads stored cover image bytes for a conversation, or undefined if missing. */
  read(workspace: string, conversation: string, avatarKey: string): Promise<{ bytes: Buffer; mediaType: string; size: number } | undefined>;
  /** Deletes a previously stored cover image blob (best effort). */
  remove(workspace: string, conversation: string, avatarKey: string | undefined): Promise<void>;
}

function blobKeyOf(workspace: string, conversation: string, avatarKey: string): string {
  const wsHash = createHash("sha256").update(workspace).digest("hex").slice(0, 24);
  const convHash = createHash("sha256").update(conversation).digest("hex").slice(0, 24);
  return `${wsHash}-${convHash}-${avatarKey}`;
}

export function mediaTypeForAvatarKey(avatarKey: string): string | undefined {
  const match = CHAT_CONVERSATION_AVATAR_KEY.exec(avatarKey);
  if (!match) return undefined;
  return AVATAR_MEDIA_TYPES[match[1] as "png" | "jpg" | "webp"];
}

/** Validates base64 image input (PNG, JPEG, or WebP up to 2 MB; strips metadata; rejects SVG/HTML/GIF). */
export function sanitizeConversationAvatar(base64Content: string): { avatarKey: string; bytes: Buffer; mediaType: string } {
  if (!base64Content || typeof base64Content !== "string") {
    throw new WorkspaceError("invalid_input", "Provide the cover image as base64-encoded PNG, JPEG, or WebP bytes.");
  }
  const compact = base64Content.trim();
  if (!compact || !/^[A-Za-z0-9+/\s]*={0,2}$/.test(compact)) {
    throw new WorkspaceError("invalid_input", "The cover image must be valid base64.");
  }
  // Base64 expands bytes by 4/3; reject grossly oversized inputs before decoding.
  if (compact.length > CHAT_CONVERSATION_AVATAR_MAX_BYTES * 2 + 1024) {
    throw new WorkspaceError("invalid_input", "A conversation cover is at most 2 MB.");
  }
  const raw = Buffer.from(compact, "base64");
  if (!raw.length) {
    throw new WorkspaceError("invalid_input", "The cover image is empty.");
  }
  if (raw.length > CHAT_CONVERSATION_AVATAR_MAX_BYTES) {
    throw new WorkspaceError("invalid_input", `A conversation cover is at most 2 MB, and this file is ${Math.ceil(raw.length / 1024)} KB.`);
  }
  const sanitized = sanitizePreviewImage(raw, undefined, CHAT_CONVERSATION_AVATAR_MAX_BYTES);
  if (!sanitized || sanitized.extension === "gif") {
    throw new WorkspaceError("invalid_input", "A conversation cover must be a PNG, JPEG, or WebP image (up to 2 MB). SVG is not allowed.");
  }
  const sha256 = createHash("sha256").update(sanitized.bytes).digest("hex");
  return {
    avatarKey: `${sha256}.${sanitized.extension}`,
    bytes: sanitized.bytes,
    mediaType: sanitized.mediaType,
  };
}

export function createConversationAvatarStore(blobs?: BlobStorage): ConversationAvatarStore {
  return createChatImageStore(blobs, sanitizeConversationAvatar, mediaTypeForAvatarKey);
}

/** Chat cover and emoji stores use separate areas and validation rules. */
export function createChatImageStore(
  blobs: BlobStorage | undefined,
  sanitize: typeof sanitizeConversationAvatar,
  mediaTypeOf: typeof mediaTypeForAvatarKey,
): ConversationAvatarStore {
  /** In-memory fallback only when tests omit BLOB_STORAGE. */
  const memory = new Map<string, Buffer>();

  return {
    async put(workspace, conversation, base64Content) {
      const { avatarKey, bytes, mediaType } = sanitize(base64Content);
      const fullKey = blobKeyOf(workspace, conversation, avatarKey);
      if (blobs) {
        if (!await blobs.stat(fullKey)) {
          const pending = await blobs.begin(fullKey);
          try {
            await pending.write([bytes], { final: true });
            await pending.commit({ size: bytes.length, sha256: avatarKey.slice(0, 64) });
          } catch (error) {
            await pending.abort().catch(() => undefined);
            throw error;
          }
        }
      } else {
        memory.set(fullKey, bytes);
      }
      return { avatarKey, mediaType, size: bytes.length };
    },

    async read(workspace, conversation, avatarKey) {
      const mediaType = mediaTypeOf(avatarKey);
      if (!mediaType) return undefined;
      const fullKey = blobKeyOf(workspace, conversation, avatarKey);
      if (blobs) {
        const stored = await blobs.stat(fullKey);
        if (!stored) return undefined;
        const chunks: Buffer[] = [];
        for await (const chunk of await blobs.read(fullKey)) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const bytes = Buffer.concat(chunks);
        return { bytes, mediaType, size: bytes.length };
      }
      const bytes = memory.get(fullKey);
      if (!bytes) return undefined;
      return { bytes, mediaType, size: bytes.length };
    },

    async remove(workspace, conversation, avatarKey) {
      if (!avatarKey || !mediaTypeOf(avatarKey)) return;
      const fullKey = blobKeyOf(workspace, conversation, avatarKey);
      if (blobs) {
        await blobs.remove(fullKey).catch(() => undefined);
      } else {
        memory.delete(fullKey);
      }
    },
  };
}

/** Registers the authenticated HTTP route serving conversation cover avatars. */
export function registerConversationAvatarRoute(
  context: Pick<ServerContext, "app" | "allow">,
  canReadAvatar: (
    workspace: string,
    userId: string,
    conversationId: string,
    avatarKey: string,
  ) => Promise<boolean>,
  store: ConversationAvatarStore,
) {
  context.app.get<{ Params: { conversation: string; key: string } }>(`${CHAT_CONVERSATION_AVATARS}/:conversation/:key`, {
    preHandler: context.allow("read"),
    schema: {
      summary: "Custom cover avatar of a Chat group conversation or space",
      tags: ["chat"],
      params: {
        type: "object",
        required: ["conversation", "key"],
        properties: {
          conversation: { type: "string", minLength: 1 },
          key: { type: "string", pattern: CHAT_CONVERSATION_AVATAR_KEY.source },
        },
      },
    },
  }, async (request, reply) => {
    const workspace = request.principal?.workspace?.id;
    const userId = request.principal?.user?.id;
    const { conversation, key } = request.params;
    if (!workspace || !userId || !CHAT_CONVERSATION_AVATAR_KEY.test(key)) {
      return reply.code(404).send({ code: "not_found", message: "No such conversation cover." });
    }
    const allowed = await canReadAvatar(workspace, userId, conversation, key);
    if (!allowed) {
      return reply.code(404).send({ code: "not_found", message: "No such conversation cover." });
    }
    const image = await store.read(workspace, conversation, key);
    if (!image) {
      return reply.code(404).send({ code: "not_found", message: "No such conversation cover." });
    }
    return reply
      .type(image.mediaType)
      .header("Content-Length", image.size)
      .header("Cache-Control", "private, max-age=31536000, immutable")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Content-Disposition", "inline")
      .send(image.bytes);
  });
}
