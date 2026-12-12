import { CONVERSATION_SUBJECT } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  sanitizeResolvedCard,
  type ResolvedCard,
  type ResolvedCardGrant,
  type ResolvedCardKind,
  type StoredResourceLink,
} from "@open-workspace/core/resource-links";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { ResourceLinkResolveItem, ResourceLinks } from "@open-workspace/server-core/resource-links";
import type { ChatRepository, StoredMessage } from "./repository.ts";

/*
 * Per-reader resource link validation, one-batch card resolution, conversation grant enrichment,
 * and CHAT-138 conversation-list / notification preview formatting (LK3; CHAT-130, CHAT-134 to CHAT-138).
 */

export const MAX_MESSAGE_LINKS = 5;

const GRANTABLE_ROLES = new Set(["viewer", "commenter", "editor"]);
export const isDriveFileCardType = (type: string) => type === "drive.file" || type === "office.link";

const KIND_LABELS_EN: Readonly<Record<ResolvedCardKind, string>> = {
  doc: "Docs",
  smartdoc: "Docs",
  sheet: "Sheets",
  slide: "Slides",
  pdf: "PDF",
  board: "Boards",
  base: "Base",
  form: "Forms",
  site: "Sites",
  event: "Event",
  meeting: "Meet",
  message: "Message",
  task: "Tasks",
  upload: "File",
  folder: "Folder",
};

const KIND_LABELS_ZH: Readonly<Record<ResolvedCardKind, string>> = {
  doc: "文档",
  smartdoc: "文档",
  sheet: "表格",
  slide: "幻灯片",
  pdf: "PDF",
  board: "白板",
  base: "多维表格",
  form: "表单",
  site: "网站",
  event: "日程",
  meeting: "会议",
  message: "消息",
  task: "任务",
  upload: "文件",
  folder: "文件夹",
};

const isChineseLocale = (locale: string | undefined) => Boolean(locale && locale.toLowerCase().startsWith("zh"));

export function cardKindLabel(kind: ResolvedCardKind, locale?: string): string {
  return (isChineseLocale(locale) ? KIND_LABELS_ZH[kind] : KIND_LABELS_EN[kind]) ?? KIND_LABELS_EN.upload;
}

export function cardKindFromFileKind(kind: string | undefined): ResolvedCardKind {
  if (!kind) return "upload";
  if (kind in KIND_LABELS_EN) return kind as ResolvedCardKind;
  if (kind === "project") return "folder";
  return "upload";
}

export type CardPreviewSummary =
  | { snippet: string; card: { state: "ok"; kind: ResolvedCardKind; name: string } }
  | { snippet: string; card: { state: "restricted" } };

/** Formats a CHAT-138 per-reader preview: `"[Docs] <title>"` when readable, else `"shared a file"`. */
export function formatCardPreview(card: ResolvedCard | undefined, locale?: string): CardPreviewSummary {
  if (card?.state === "ok") {
    const label = cardKindLabel(card.kind, locale);
    return {
      snippet: `[${label}] ${card.name}`,
      card: { state: "ok", kind: card.kind, name: card.name },
    };
  }
  return {
    snippet: isChineseLocale(locale) ? "分享了一个文件" : "shared a file",
    card: { state: "restricted" },
  };
}

/**
 * Validates submitted workspace links or extracts them from message text when `chat.linkCards.workspace` is on.
 * Re-parses every submitted link through `RESOURCE_LINKS.parse`, drops mismatched refs, deduplicates, and caps at 5.
 */
export function normalizeMessageLinks(
  resourceLinks: ResourceLinks | undefined,
  workspace: string,
  text: string,
  submitted: readonly StoredResourceLink[] | undefined,
  enabled: boolean,
): StoredResourceLink[] {
  if (!enabled || !resourceLinks) return [];
  const results: StoredResourceLink[] = [];
  const seen = new Set<string>();

  if (submitted !== undefined) {
    for (const candidate of submitted) {
      if (!candidate || typeof candidate.url !== "string" || !candidate.ref) continue;
      if (candidate.ref.workspace && candidate.ref.workspace !== workspace) continue;
      const parsed = resourceLinks.parse(candidate.url, workspace);
      if (!parsed) continue;
      if (parsed.ref.type !== candidate.ref.type || parsed.ref.id !== candidate.ref.id) continue;
      const dedupeKey = JSON.stringify([parsed.ref.type, parsed.ref.id, parsed.target ?? null]);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      results.push({
        url: parsed.url,
        ref: parsed.ref,
        ...(parsed.target ? { target: parsed.target } : {}),
      });
      if (results.length >= MAX_MESSAGE_LINKS) break;
    }
    return results;
  }

  const extracted = resourceLinks.extract(text, { workspace, limit: MAX_MESSAGE_LINKS });
  for (const item of extracted) {
    results.push({
      url: item.url,
      ref: item.ref,
      ...(item.target ? { target: item.target } : {}),
    });
  }
  return results;
}

export interface CardEnrichmentDeps {
  repository: ChatRepository;
  authorization?: Authorization;
  documents?: Documents;
  rolesOf(workspace: string, users: string[]): Promise<Map<string, ExecutionContext["role"]>>;
}

/** Resolve each file once for this reader. Sharing grants and member counts belong to the room where it was posted. */
export async function messageResourceCards(
  context: ExecutionContext,
  resourceLinks: ResourceLinks | undefined,
  groups: { conversation: string; messages: StoredMessage[] }[],
  deps: CardEnrichmentDeps,
) {
  const files = new Map<string, Map<string, ResolvedCard>>();
  const links = new Map<string, ResolvedCard[]>();
  if (!resourceLinks) return { files, links };
  const items: ResourceLinkResolveItem[] = [];
  const fileSlots = new Map<string, number>();
  const rooms = groups.map(({ conversation, messages }) => {
    const ids = [...new Set(messages.flatMap(message => message.files))];
    const slots = ids.map(id => {
      let slot = fileSlots.get(id);
      if (slot === undefined) {
        slot = items.length;
        fileSlots.set(id, slot);
        items.push({ ref: { workspace: context.workspace, type: "drive.file", id } });
      }
      return slot;
    });
    const sources: string[] = [];
    for (const message of messages) {
      for (const link of message.links ?? []) {
        slots.push(items.length);
        sources.push(message.id);
        items.push({ ref: link.ref, ...(link.target ? { target: link.target } : {}), url: link.url });
      }
    }
    return { conversation, ids, slots, sources };
  });
  if (!items.length) return { files, links };
  const resolved = (await resourceLinks.resolve(context, items)).map(sanitizeResolvedCard);
  for (const { conversation, ids, slots, sources } of rooms) {
    if (!slots.length) continue;
    const cards = await enrichResourceCards(context, slots.map(slot => resolved[slot]), conversation, deps);
    files.set(conversation, new Map(ids.map((id, index) => [id, cards[index]])));
    for (const [index, source] of sources.entries()) {
      const entries = links.get(source) ?? [];
      entries.push(cards[ids.length + index]);
      links.set(source, entries);
    }
  }
  return { files, links };
}

/**
 * Resolves a batch of resource items in a single `RESOURCE_LINKS.resolve` call and, when `conversationId` is given,
 * enriches shareable `drive.file` cards (`card.reader.canShare`) with `grant` and `cannotOpen`.
 */
export async function resolveResourceCards(
  context: ExecutionContext,
  resourceLinks: ResourceLinks,
  items: readonly ResourceLinkResolveItem[],
  conversationId: string | undefined,
  deps: CardEnrichmentDeps,
): Promise<ResolvedCard[]> {
  if (!items.length) return [];
  const resolved = (await resourceLinks.resolve(context, items)).map(sanitizeResolvedCard);
  return conversationId ? enrichResourceCards(context, resolved, conversationId, deps) : resolved;
}

async function enrichResourceCards(context: ExecutionContext, resolved: ResolvedCard[], conversationId: string, deps: CardEnrichmentDeps) {
  const shareableIds = [
    ...new Set(
      resolved
        .filter((card): card is Extract<ResolvedCard, { state: "ok" }> =>
          card.state === "ok" && isDriveFileCardType(card.ref.type) && card.reader.canShare)
        .map((card) => card.ref.id),
    ),
  ];
  if (!shareableIds.length) return resolved;

  const members = (await deps.repository.members(context.workspace, conversationId))
    .filter((member) => member.state === "active" && member.user !== context.actor.id);
  const memberIds = members.map((member) => member.user);
  const memberSet = new Set(memberIds);
  const roles = memberIds.length ? await deps.rolesOf(context.workspace, memberIds) : new Map<string, ExecutionContext["role"]>();

  const enrichment = new Map<string, { grant?: ResolvedCardGrant; cannotOpen: number }>();

  await Promise.all(shareableIds.map(async (fileId) => {
    let grant: ResolvedCardGrant | undefined;
    if (deps.authorization?.access) {
      const access = await deps.authorization.access(context, { workspace: context.workspace, type: "drive.file", id: fileId }).catch(() => undefined);
      if (access) {
        const convGrant = access.grants.find(
          (entry) => !entry.inherited && entry.subject.kind === CONVERSATION_SUBJECT && entry.subject.id === conversationId,
        ) ?? access.grants.find(
          (entry) => entry.subject.kind === CONVERSATION_SUBJECT && entry.subject.id === conversationId,
        );
        if (convGrant && GRANTABLE_ROLES.has(convGrant.role)) {
          grant = { to: "conversation", role: convGrant.role as "viewer" | "commenter" | "editor" };
        } else {
          const directMembers = new Set<string>();
          for (const entry of access.grants) {
            if (!entry.inherited && entry.subject.kind === "user" && memberSet.has(entry.subject.id)) {
              directMembers.add(entry.subject.id);
            }
          }
          if (directMembers.size > 0) {
            grant = { to: "members", count: directMembers.size };
          }
        }
      }
    }

    let cannotOpen = 0;
    if (deps.documents && members.length) {
      const checks = await Promise.all(members.map(async (member) => {
        const role = roles.get(member.user);
        if (!role) return true;
        const theirs: ExecutionContext = {
          workspace: context.workspace,
          role,
          actor: { id: member.user, name: member.user, kind: "person" },
          scopes: ["read"],
          channel: context.channel,
          requestId: context.requestId,
        };
        return deps.documents!.allowed(callerOf(theirs), fileId, "read").catch(() => false);
      }));
      cannotOpen = checks.filter((allowed) => !allowed).length;
    }

    enrichment.set(fileId, { ...(grant ? { grant } : {}), cannotOpen });
  }));

  return resolved.map((card) => {
    if (card.state !== "ok" || !isDriveFileCardType(card.ref.type) || !card.reader.canShare) return card;
    const extra = enrichment.get(card.ref.id);
    if (!extra) return card;
    return {
      ...card,
      ...(extra.grant ? { grant: extra.grant } : {}),
      cannotOpen: extra.cannotOpen,
    };
  });
}
