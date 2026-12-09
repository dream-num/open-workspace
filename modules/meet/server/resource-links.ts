import type { ExecutionContext } from "@open-workspace/core/context";
import { meetingCodeOf } from "@open-workspace/core/meeting-code";
import type {
  ResolvedCard,
  ResolvedCardReader,
  ResourceLinkDeclaration,
} from "@open-workspace/core/resource-links";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type {
  ResourceLinkModuleResolver,
  ResourceLinkResolveItem,
} from "@open-workspace/server-core/resource-links";
import type { TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import type { MeetingAccess, MeetingRecord, MeetRepository } from "./repository.ts";
import { MEETING_ORIGIN } from "./service.ts";

/*
 * Meet workspace resource links and per-reader card resolver (LK2; CHAT-129).
 *
 * Resolves `meet.meeting` references by meeting id or meeting code under Meet's admission and visibility rules.
 * Unauthorized, restricted-non-invitee, missing, or cross-organization meetings resolve strictly to
 * `{ ref, state: "restricted" }` with no private metadata.
 */

export const meetResourceLinks: ResourceLinkDeclaration = {
  module: "meet",
  patterns: [
    "#/meet/call/:meeting",
    "#/meet/join/:meeting",
    "#/meet/:meeting",
  ],
  types: ["meet.meeting"],
  idParam: "meeting",
};

function restrictedOf(item: ResourceLinkResolveItem): ResolvedCard {
  return {
    ref: item.ref,
    ...(item.target ? { target: item.target } : {}),
    ...(item.url ? { url: item.url } : {}),
    state: "restricted",
  };
}

function standingOf(meeting: MeetingRecord, user: string): "host" | "cohost" | "invited" | "none" {
  if (meeting.host === user) return "host";
  if (meeting.cohosts.includes(user)) return "cohost";
  if (meeting.invitees.includes(user)) return "invited";
  return "none";
}

function readerFor(standing: "host" | "cohost" | "invited" | "none"): ResolvedCardReader {
  if (standing === "host" || standing === "cohost") return { role: "manager", canShare: true, canManage: true };
  if (standing === "invited") return { role: "editor", canShare: false, canManage: false };
  return { role: "viewer", canShare: false, canManage: false };
}

export function meetResourceLinkResolver(options: {
  repository: MeetRepository;
  calls: Calls;
  memberships?: Memberships;
  trustedDomains?: () => TrustedDomains | undefined;
  defaults: (workspace: string) => Promise<{ access: MeetingAccess; guests: boolean }>;
}): ResourceLinkModuleResolver {
  const { repository, calls, memberships, trustedDomains, defaults } = options;

  return {
    declaration: meetResourceLinks,
    async resolve(context: ExecutionContext, items: readonly ResourceLinkResolveItem[]): Promise<readonly ResolvedCard[]> {
      const results: ResolvedCard[] = [];
      for (const item of items) {
        if (item.ref.type !== "meet.meeting") {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.workspace && item.ref.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }

        const byId = await repository.meeting(context.workspace, item.ref.id);
        let meeting = byId;
        let matchedByCode = false;
        if (!meeting) {
          const code = meetingCodeOf(item.ref.id);
          if (code) {
            const byCode = await repository.meetingByCode(code);
            if (byCode && byCode.workspace === context.workspace) {
              meeting = byCode;
              matchedByCode = true;
            }
          }
        }
        if (!meeting || meeting.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }

        const standing = standingOf(meeting, context.actor.id);
        if (context.role === "guest") {
          const orgDefaults = await defaults(context.workspace);
          if (!meeting.guests || !orgDefaults.guests) {
            results.push(restrictedOf(item));
            continue;
          }
          const trusted = trustedDomains?.();
          if (trusted) {
            const allowedDomain = await trusted.checkUser(context.workspace, context.actor.id, "invite").then(() => true, () => false);
            if (!allowedDomain) {
              results.push(restrictedOf(item));
              continue;
            }
          }
          if (standing === "none") {
            const person = (await memberships?.people(context.workspace, [context.actor.id]).catch(() => []))?.[0];
            const ext = person?.email
              ? await repository.externalInviteByEmail(context.workspace, meeting.id, person.email)
              : undefined;
            if (!ext) {
              results.push(restrictedOf(item));
              continue;
            }
          }
        } else if (standing === "none") {
          // By id, only people named on the meeting see it; by code, restricted meetings still hide details from non-invitees.
          if (!matchedByCode || meeting.access === "restricted") {
            results.push(restrictedOf(item));
            continue;
          }
        }

        const host = (await memberships?.people(meeting.workspace, [meeting.host]).catch(() => []))?.[0];
        const running = await calls.running(meeting.workspace, { type: MEETING_ORIGIN, id: meeting.id }).catch(() => undefined);
        const ownerId = meeting.host || "unknown";
        results.push({
          ref: item.ref,
          ...(item.target ? { target: item.target } : {}),
          ...(item.url ? { url: item.url } : {}),
          state: "ok",
          kind: "meeting",
          name: meeting.title?.trim() || meeting.code,
          owner: {
            id: ownerId,
            name: host?.name ?? ownerId,
            isCaller: ownerId === context.actor.id,
          },
          activity: {
            savedAt: Math.max(0, Math.floor(meeting.createdAt || 0)),
          },
          reader: readerFor(standing),
          summarize: false,
          details: {
            code: meeting.code,
            access: meeting.access,
            timeZone: meeting.timeZone,
            ...(meeting.start !== undefined ? { start: meeting.start } : {}),
            ...(meeting.end !== undefined ? { end: meeting.end } : {}),
            live: Boolean(running),
            ...(running ? { callState: running.state } : {}),
          },
        });
      }
      return results;
    },
  };
}
