import { createHash, randomUUID } from "node:crypto";
import { CHAT_EMOJI_BYTES, CHAT_EMOJI_NAME, CHAT_EMOJI_PATH, imageEmojiPattern, imageEmojiUrl, type ChatEmoji, type ChatEmojiList } from "@open-workspace/chat-contracts";
import { blocks, type Inline, type Mention } from "@open-workspace/chat-contracts/text";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Events } from "@open-workspace/server-core/events";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { createChatImageStore } from "./avatar.ts";
import { sanitizePreviewImage } from "./link-preview.ts";
import type { ChatRepository } from "./repository.ts";
import type { ChatSettings } from "./settings.ts";

function sanitizeEmoji(content: string) {
  if (content.length > Math.ceil(CHAT_EMOJI_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) {
    throw new WorkspaceError("invalid_input", "Provide a base64 image up to 256 KB.");
  }
  const image = sanitizePreviewImage(Buffer.from(content, "base64"), undefined, CHAT_EMOJI_BYTES, { keepPngAnimation: true, maxDimension: 1024 });
  if (!image) throw new WorkspaceError("invalid_input", "Use a PNG, GIF, WebP or JPEG up to 256 KB and 1024 pixels per side.");
  const hash = createHash("sha256").update(image.bytes).digest("hex");
  return { avatarKey: `${hash}.${image.extension}`, bytes: image.bytes, mediaType: image.mediaType };
}

export function createEmojiService(repository: ChatRepository, settings: ChatSettings, blobs?: BlobStorage, events?: Events) {
  const store = createChatImageStore(blobs, sanitizeEmoji, key => {
    const extension = /^[a-f0-9]{64}\.(png|gif|webp|jpg)$/.exec(key)?.[1];
    if (extension) return extension === "jpg" ? "image/jpeg" : `image/${extension}`;
  });

  async function permissions(context: ExecutionContext) {
    const admin = administers(context.role);
    const { emojiUploads, emojiReview } = await settings.emojiPolicy(context.workspace);
    const canUpload = context.actor.kind === "person" && (admin || (context.role === "member" && emojiUploads));
    return { canUpload, requiresReview: !admin && emojiReview };
  }

  return {
    async available(workspace: string, token: string) {
      if (!imageEmojiUrl(token)) return false;
      if (!token.startsWith(":org_")) return true;
      return (await repository.emoji(workspace, token.slice(5, -1)))?.status === "approved";
    },

    async list(context: ExecutionContext): Promise<ChatEmojiList> {
      const rows = await repository.emojis(context.workspace, context.actor.id, administers(context.role));
      const items: ChatEmoji[] = [];
      for (const { id, name, status } of rows) {
        if (status !== "removed") items.push({ id, name, status });
      }
      return { ...await permissions(context), items };
    },

    async upload(context: ExecutionContext, name: string, content: string): Promise<ChatEmoji> {
      const { canUpload, requiresReview } = await permissions(context);
      if (!canUpload) throw new WorkspaceError("forbidden", "Member emoji uploads are disabled.");
      if (!CHAT_EMOJI_NAME.test(name)) throw new WorkspaceError("invalid_input", "Choose a short emoji name.");
      const item: ChatEmoji = { id: randomUUID(), name, status: requiresReview ? "pending" : "approved" };
      const { workspace, actor } = context;
      const { avatarKey } = await store.put(workspace, item.id, content);
      try {
        const added = await repository.addEmoji(workspace, { ...item, creator: actor.id, blob: avatarKey });
        if (!added) throw new WorkspaceError("conflict", "That emoji name is already taken.");
      } catch (error) {
        await store.remove(workspace, item.id, avatarKey);
        throw error;
      }
      await events?.publish(context, "chat.emoji.changed", { emoji: item.id, status: item.status }, { subject: actor.id });
      return item;
    },

    async review(context: ExecutionContext, id: string, action: "approve" | "reject" | "remove") {
      if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only organization administrators can review emoji.");
      const item = await repository.reviewEmoji(context.workspace, id, action);
      if (!item) throw new WorkspaceError("conflict", "This emoji is no longer available for that action.");
      if (action !== "approve") await store.remove(context.workspace, item.id, item.blob);
      const status = action === "reject" ? "rejected" : item.status;
      await events?.publish(context, "chat.emoji.changed", { emoji: id, status }, { subject: item.creator });
      return { id, status };
    },

    async check(workspace: string, text?: string, mentions?: Mention[], everyone?: boolean) {
      if (!text?.includes(":org_")) return;
      const names = new Set<string>();
      function collect(nodes: Inline[]) {
        for (const node of nodes) {
          if ("children" in node) collect(node.children);
          if (node.type !== "text") continue;
          for (const [, pack, name] of node.text.matchAll(imageEmojiPattern)) {
            if (pack === "org") names.add(name);
          }
        }
      }
      for (const block of blocks(text, mentions, everyone)) {
        if (block.type === "paragraph") collect(block.children);
        if (block.type === "list") block.items.forEach(collect);
      }
      if (names.size > 24) throw new WorkspaceError("invalid_input", "Use at most 24 different custom emoji per message.");
      for (const name of names) {
        if ((await repository.emoji(workspace, name))?.status !== "approved") {
          throw new WorkspaceError("invalid_input", "This custom emoji is not available.");
        }
      }
    },

    async read(workspace: string, name: string, viewer: string, admin: boolean, preview?: string) {
      const item = await repository.emoji(workspace, name);
      if (!item) return;
      if (item.status !== "approved" && (preview !== item.id || (!admin && viewer !== item.creator))) return;
      return store.read(workspace, item.id, item.blob);
    },
  };
}

export function registerEmojiRoute({ app, allow }: Pick<ServerContext, "app" | "allow">, emoji: ReturnType<typeof createEmojiService>) {
  app.get<{ Params: { name: string }; Querystring: { preview?: string } }>(`${CHAT_EMOJI_PATH}/:name`, {
    preHandler: allow("read"),
    schema: {
      summary: "Read an organization emoji or preview a pending submission",
      tags: ["chat"],
      params: { type: "object", required: ["name"], properties: { name: { type: "string", pattern: CHAT_EMOJI_NAME.source } } },
      querystring: { type: "object", properties: { preview: { type: "string" } } },
    },
  }, async (request, reply) => {
    const { workspace, user } = request.principal ?? {};
    const image = workspace && user && await emoji.read(workspace.id, request.params.name, user.id, administers(workspace.role), request.query.preview);
    if (!image) return reply.code(404).send({ code: "not_found", message: "No such emoji." });
    return reply.type(image.mediaType)
      .header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("Cross-Origin-Resource-Policy", "same-origin")
      .send(image.bytes);
  });
}
