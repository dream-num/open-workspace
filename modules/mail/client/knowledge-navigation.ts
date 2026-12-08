import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { AnchorResolutionResult, PinnedAnchor } from "@open-workspace/core/anchors";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { knowledgeCapabilities, type KnowledgePassage } from "@open-workspace/core/knowledge";
import {
  MAIL_MESSAGE_RESOURCE,
  mailPartAnchorHref,
  parseMailPartAnchorQuery,
  type MailPartAnchor,
  type ParsedMailPartQuery,
} from "@open-workspace/mail-contracts";
import { mailApi } from "./api.ts";

/*
 * Web Mail passage navigation for `mailPart` anchors (BP87; Z.17 E.8, E.9).
 * Builds and parses deep links to mail paragraphs (`#/mail/message/<id>?mailbox=...&part=...&offset=...&quote=...`),
 * navigates to them, and resolves pinned anchors against the server under the caller's live rights.
 */

export { mailPartAnchorHref, parseMailPartAnchorQuery, type MailPartAnchor, type ParsedMailPartQuery };

export interface ParsedMailPartRoute extends ParsedMailPartQuery {
  mailbox?: string;
  message?: string;
}

export interface MailPassageNavigationHandler {
  readonly kind: "mailPart";
  href(anchor: MailPartAnchor, revision?: string): string;
  open(anchor: MailPartAnchor, options?: { revision?: string; target?: "_self" | "_blank" }): string;
  parse(route: string): ParsedMailPartRoute;
}

type MailNavigationListener = (anchor: MailPartAnchor, href: string) => void;
const listeners = new Set<MailNavigationListener>();

function splitRouteQuery(route: string): [string, string] {
  const q = route.indexOf("?");
  return q < 0 ? [route, ""] : [route.slice(0, q), route.slice(q + 1)];
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parses a Web Mail route (`#/mail/message/<id>?...` or `#/mail/<mailbox>/<view>/<id>?...`) for `mailPart` anchor params. */
export function parseMailPartRoute(route: string): ParsedMailPartRoute {
  const [rawPath, rawQuery] = splitRouteQuery(route);
  const segments = rawPath.replace(/^#/, "").split("/");
  // segments: ["", "mail", ...]
  if (segments[1] !== "mail") return {};
  const third = segments[2];
  const fourth = segments[3];
  const rest = segments.slice(4);
  let mailbox: string | undefined;
  let message: string | undefined;
  if (third === "message" && fourth) {
    message = safeDecode(fourth);
    mailbox = new URLSearchParams(rawQuery).get("mailbox")?.trim() || undefined;
  } else if (third) {
    mailbox = safeDecode(third);
    if ((fourth === "search" || fourth === "label") && rest[1]) {
      message = safeDecode(rest[1]);
    } else if (fourth && rest[0]) {
      message = safeDecode(rest[0]);
    }
  }
  const parsed = parseMailPartAnchorQuery(rawQuery, { mailboxId: mailbox, messageId: message });
  return {
    ...(mailbox ? { mailbox } : {}),
    ...(message ? { message } : {}),
    ...parsed,
  };
}

/** Navigates the browser to the exact mail paragraph represented by a `mailPart` anchor and returns its hash URL. */
export function openMailPartAnchor(
  anchor: MailPartAnchor,
  options?: { revision?: string; target?: "_self" | "_blank" },
): string {
  const href = mailPartAnchorHref(anchor, options?.revision);
  for (const listener of listeners) listener(anchor, href);
  if (typeof window !== "undefined") {
    if (options?.target === "_blank") {
      window.open(href, "_blank", "noopener,noreferrer");
    } else {
      window.location.hash = href;
    }
  }
  return href;
}

/** Registers a listener invoked when `openMailPartAnchor` navigates to a `mailPart` anchor. */
export function registerMailPassageNavigation(listener: MailNavigationListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Canonical passage-navigation descriptor for Mail's `mailPart` anchor kind. */
export const mailPassageNavigation: MailPassageNavigationHandler = {
  kind: "mailPart",
  href: mailPartAnchorHref,
  open: openMailPartAnchor,
  parse: parseMailPartRoute,
};

function unavailableTarget(
  anchor: MailPartAnchor,
  reason: "deleted" | "unreadable" | "not_found",
  revision?: string,
  workspace = DEFAULT_WORKSPACE,
): AnchorResolutionResult {
  const pinned: PinnedAnchor = {
    resource: { workspace, type: MAIL_MESSAGE_RESOURCE, id: JSON.stringify([anchor.mailboxId, anchor.messageId]) },
    anchor,
    ...(revision ? { revision } : {}),
  };
  return {
    status: "unavailable",
    pinned,
    reason,
    unavailableReason: reason,
  };
}

/**
 * Resolves a `mailPart` target (either direct route anchor params or an opaque Knowledge passage ID)
 * against the server under the caller's live permissions.
 */
export async function resolveMailPartTarget(target: {
  anchor?: MailPartAnchor;
  revision?: string;
  passageId?: string;
  fallbackMailbox?: string;
  workspace?: string;
}): Promise<AnchorResolutionResult | undefined> {
  let anchor = target.anchor;
  let revision = target.revision;

  if (target.passageId) {
    try {
      const passage = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id: target.passageId });
      if (passage.anchor.kind === "mailPart") {
        anchor = passage.anchor;
        revision = revision ?? passage.revision;
      } else if (!anchor) {
        return undefined;
      }
    } catch (failure) {
      // When a direct `target.anchor` is available, fall through to Mail's anchor resolver so live rights/deletion
      // checks report the exact `unreadable` or `deleted` reason instead of masking it behind a 404 from knowledge.
      if (!anchor) {
        const reason = failure instanceof CapabilityRefusal && failure.code === "forbidden" ? "unreadable" : "not_found";
        return unavailableTarget(
          { kind: "mailPart", mailboxId: target.fallbackMailbox || "", messageId: target.passageId, mimePart: "text/plain", startOffset: 0 },
          reason,
          revision,
          target.workspace,
        );
      }
    }
  }

  if (!anchor) return undefined;
  const mailbox = anchor.mailboxId || target.fallbackMailbox || "";
  if (!mailbox) return undefined;
  const resolvedInput = {
    mailbox,
    message: anchor.messageId,
    mimePart: anchor.mimePart,
    startOffset: anchor.startOffset,
    ...(anchor.quote ? { quote: anchor.quote } : {}),
    ...(revision ? { revision } : {}),
  };

  try {
    return await mailApi.resolveAnchor(resolvedInput);
  } catch (failure) {
    const code = failure instanceof CapabilityRefusal ? failure.code : "";
    const reason = code === "forbidden" || code === "unauthenticated"
      ? "unreadable"
      : code === "not_found"
        ? "deleted"
        : "not_found";
    return unavailableTarget({ ...anchor, mailboxId: mailbox }, reason, revision, target.workspace);
  }
}
