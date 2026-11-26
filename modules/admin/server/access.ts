import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { explainedActions, type AccessReason, type ExplainedAction, type PersonAccessExplanation } from "@open-workspace/core/operations";
import { administers } from "@open-workspace/core/organization";
import type { AccessExplanation } from "@open-workspace/core/access";
import type { AccessReasons } from "@open-workspace/server-core/access-reasons";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";

/*
 * Why someone can or cannot (EN3; ENT-045): for one person and one file, whether they may open, change, download or
 * share it, and every reason. The authorization service decides it as it would for that person's own request, so the
 * answer is the rule that runs, not a description of it: their membership, their role and where it comes from
 * (AUTH-04), the file's settings and the organization's policy that draw a line, what other modules add through
 * ACCESS_REASONS (a protection and the browsers approved for it, EN2), and the access taken away from the file, from
 * the audit. An organization's administrators ask it in Admin and on the command line; nothing of the file's content
 * is read.
 */

const reasonSchema: JsonSchema = {
  type: "object", required: ["kind", "message"],
  properties: {
    kind: { enum: ["membership", "role", "setting", "policy", "drive", "agent", "protection", "browser", "revocation"] }, allows: { type: "boolean" }, message: { type: "string" },
    role: { type: "string" }, setting: { type: "string" }, where: { type: "string" }, at: { type: "number" }, by: { type: "string" },
  },
};
const answerSchema: JsonSchema = { type: "object", required: ["allowed", "reasons"], properties: { allowed: { type: "boolean" }, reasons: { type: "array", items: reasonSchema } } };

export const accessExplain: CapabilityDefinition = {
  id: "admin.access.explain", version: 1, module: "admin", kind: "query", effect: "none", idempotent: true, openWorld: false, execution: "inline",
  acts: [{ act: "read", resource: "authorization.grant" }],
  channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, audited: true, requires: { scopes: ["read"] },
  description: "Why a person can or cannot open, change, download or share a file of the organization, for its administrators: each with whether it is allowed and every reason, from their membership, their role on the file and where it comes from, the file's settings and the organization's policy, the file's protection and the person's approved browsers where those are kept, and the access taken away from the file. Reads no content.",
  input: {
    type: "object", required: ["user", "file"], additionalProperties: false,
    properties: { user: { type: "string", minLength: 1, description: "The person's id, as organization.member.list names them." }, file: { type: "string", minLength: 1, description: "The file's or folder's id." } },
  },
  output: {
    type: "object", required: ["person", "file", "role", "owner", "sources", "actions", "settings", "more", "revocations"],
    properties: {
      person: { type: "object", required: ["id", "member"], properties: { id: { type: "string" }, name: { type: "string" }, member: { type: "boolean" }, role: { type: "string" } } },
      file: { type: "object", required: ["id"], properties: { id: { type: "string" }, name: { type: "string" } } },
      role: { type: ["string", "null"] }, owner: { type: "boolean" }, sources: { type: "array", items: { type: "object" } },
      actions: { type: "object", required: Object.keys(explainedActions), properties: Object.fromEntries(Object.keys(explainedActions).map((action) => [action, answerSchema])) },
      settings: { type: "array", items: { type: "object" } }, more: { type: "array", items: reasonSchema }, revocations: { type: "array", items: reasonSchema },
    },
  },
};

/** The audit's records of calls that took access to a file away. */
const REVOKING = /\.(revoke|remove)$|\.member\.remove$|\.access\.revoke$/;

const limitText: Record<string, string> = {
  role: "Their role on the file is not enough",
  setting: "A setting of the file draws the line",
  policy: "The organization's policy draws the line",
  drive: "The shared drive's settings draw the line",
  agent: "A rule of the person's agent draws the line",
};

export function accessCapabilities(options: { authorization?: () => Authorization | undefined; memberships?: Memberships; audit?: AuditRepository; events?: Events; reasons?: AccessReasons }): Capability[] {
  return [{
    definition: accessExplain,
    run: (async (input: { user: string; file: string }, context: ExecutionContext): Promise<PersonAccessExplanation> => {
      if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators ask why someone can or cannot.");
      const authorization = options.authorization?.();
      if (!authorization) throw new WorkspaceError("not_configured", "This server has no authorization service to ask.");
      const resource = { workspace: context.workspace, type: "drive.file", id: input.file };
      // The file as Admin sees it: its settings, and whether it is the organization's at all.
      const listed = await authorization.administer(context, resource);
      const organizations = await options.memberships?.of(input.user) ?? [];
      const membership = organizations.find((organization) => organization.id === context.workspace);
      const person = (await options.memberships?.people(context.workspace, [input.user]))?.[0];
      const membershipReason: AccessReason = membership
        ? { kind: "membership", allows: true, role: membership.role as never, message: `An active member of the organization, as ${membership.role}.` }
        : { kind: "membership", allows: false, message: "Not an active member of the organization: never joined, suspended or removed. Nothing of it is open to them." };

      let explained: AccessExplanation | undefined;
      if (membership) {
        const theirs: ExecutionContext = {
          workspace: context.workspace, actor: { id: input.user, name: person?.name ?? input.user, kind: "person" }, role: membership.role,
          scopes: ["read", "write"], channel: context.channel, requestId: context.requestId, ...(context.localization ? { localization: context.localization } : {}),
        };
        explained = await authorization.explain(theirs, resource).catch((error: unknown) => {
          if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
          throw error;
        });
      }
      const more = await options.reasons?.of(context.workspace, input.user, resource) ?? [];
      const blocking = more.filter((reason) => reason.allows === false);
      // Protection and approved browsers hold the content back, never who may share it (AUTH-12, decision 0044).
      const contentOnly = new Set<AccessReason["kind"]>(["protection", "browser"]);
      const roleReason: AccessReason = explained
        ? {
          kind: "role", allows: true, role: explained.role ?? undefined,
          message: explained.owner ? "They own the file." : `${explained.role} on the file, from ${explained.sources.map((source) => source.via === "folder" || source.via === "drive" ? `${source.via} ${source.on}` : source.via).join(", ")}.`,
        }
        : { kind: "role", allows: false, message: membership ? "No role on the file: it was not shared with them, with a group of theirs or with the organization, and they are not in its shared drive." : "No role: they are not an active member." };

      const actions = Object.fromEntries((Object.entries(explainedActions) as [ExplainedAction, keyof AccessExplanation["actions"]][]).map(([asked, action]) => {
        const answer = explained?.actions[action];
        const reasons: AccessReason[] = [membershipReason, roleReason];
        if (answer && !answer.allowed && answer.limitedBy) {
          const limit = answer.limitedBy;
          reasons.push({
            kind: limit.kind, allows: false, ...(limit.setting ? { setting: limit.setting } : {}), ...(limit.where ? { where: limit.where } : {}), ...(limit.needs ? { role: limit.needs } : {}),
            message: `${limitText[limit.kind] ?? "A rule draws the line"}${limit.setting ? ` (${limit.setting})` : ""}${limit.needs ? `: it needs ${limit.needs}` : ""}${limit.where ? `, set on ${limit.where}` : ""}.`,
          });
        }
        reasons.push(...more);
        const holding = asked === "share" ? blocking.filter((reason) => !contentOnly.has(reason.kind)) : blocking;
        return [asked, { allowed: Boolean(answer?.allowed) && holding.length === 0, reasons }];
      })) as PersonAccessExplanation["actions"];

      // Access taken away from the file: the authorization service's events that removed a grant on it, and what
      // administrators did to it from Admin, as the audit has them.
      const taken: AccessReason[] = (await options.events?.list({ workspace: context.workspace, type: "authorization.access.changed", limit: 500 }) ?? [])
        .filter((event) => event.subject === input.file && (event.data as { removed?: boolean }).removed === true)
        .map((event) => {
          const subject = (event.data as { subject?: { kind: string; id?: string } }).subject;
          const whose = subject?.kind === "members" ? "everyone in the organization" : subject?.id ?? "someone";
          return { kind: "revocation", at: Date.parse(event.time), by: event.actorid, message: `Access of ${whose} taken away by ${event.actorid}.` };
        });
      const administered: AccessReason[] = options.audit
        ? (await options.audit.list({ workspace: context.workspace, resource: input.file, outcome: "done", limit: 200 }))
          .filter((record) => REVOKING.test(record.capability))
          .map((record) => ({ kind: "revocation", at: record.at, by: record.actor.name || record.actor.id, message: `${record.capability} by ${record.actor.name || record.actor.id}.` }))
        : [];
      const revocations = [...taken, ...administered].sort((left, right) => (right.at ?? 0) - (left.at ?? 0)).slice(0, 20);

      return {
        person: { id: input.user, ...(person?.name ? { name: person.name } : {}), member: Boolean(membership), ...(membership ? { role: membership.role } : {}) },
        file: { id: input.file },
        role: explained?.role ?? null, owner: explained?.owner ?? false, sources: explained?.sources ?? [],
        actions, settings: listed.settings, more, revocations,
      };
    }) as Capability["run"],
  }];
}
