import {
  resolvePinnedAnchor,
  type AnchorResolutionResult,
  type PinnedAnchor,
} from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { PassageAnchor, SourcePassage } from "@open-workspace/core/knowledge";
import { administers } from "@open-workspace/core/organization";
import {
  AUTOMATION_EXTERNAL_REF_CAPABILITIES,
  formatExternalStatusAsOf,
  TRACE_REFS_DRIVERS_EVENTS,
  type StoredExternalRecordReference,
} from "@open-workspace/core/trace-propagation";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { IndexedSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant } from "@open-workspace/server-core/knowledge-query";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import type { AutomationRepository } from "./repository.ts";

/*
 * Canonical `outsideRecord` PassageAnchor Producer & Live-Rights Anchor Resolver (BP78; Z.17 E.8, E.9):
 *   - Piece 1 of Z.17 E.9: emits canonical `PassageAnchor` of `kind: "outsideRecord"`
 *     (`{ kind: "outsideRecord", connectionId, recordId, field? }`) from Automation's `PassageSource`
 *     covering every stored `ExternalRecordReference` (status/timestamp metadata only — NEVER copies remote payloads).
 *   - Enforces live caller connection (and optional decision) read access fail-closed BEFORE any existence check
 *     in both `readableRevisions` and `resolve` (decision 0081 / E.8).
 */

export const OUTSIDE_RECORD_ANCHOR_RESOURCE = "automation.externalRef";

export type OutsideRecordPassageAnchor = Extract<PassageAnchor, { kind: "outsideRecord" }>;

export interface OutsideRecordAccessDeps {
  automationRepository?: AutomationRepository;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  memberships?: Pick<Memberships, "groupsOf">;
  decisions?: () => ProjectRecordsPort | undefined;
}

export interface OutsideRecordPassageSourceOptions extends OutsideRecordAccessDeps {
  repository: CrossSystemTracesRepository;
  capabilities?: () => CapabilityRegistry | undefined;
  isOn?: (workspace: string) => Promise<boolean>;
}

export interface OutsideRecordAnchorResolverOptions extends OutsideRecordAccessDeps {
  repository: CrossSystemTracesRepository;
}

export interface OutsideRecordAnchorResolver {
  resolve(
    context: ExecutionContext,
    input: { connectionId: string; recordId: string; field?: string; revision?: string },
  ): Promise<{ resolution: AnchorResolutionResult; reference?: StoredExternalRecordReference }>;
}

export async function isUnrestrictedAdminPrivilege(
  context: ExecutionContext,
  adminPrivileges?: () => AdminPrivilegeService | undefined,
): Promise<boolean> {
  if (context.actor.kind === "system") return true;
  if (context.role === "guest") return false;
  if (context.delegation && !context.delegation.administer) return false;
  if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
  const svc = adminPrivileges?.();
  if (svc) {
    return svc.isUnrestrictedAdmin(context);
  }
  return administers(context.role) || context.scopes.includes("admin");
}

export async function hasConnectionsAdminPrivilege(
  context: ExecutionContext,
  adminPrivileges?: () => AdminPrivilegeService | undefined,
): Promise<boolean> {
  if (await isUnrestrictedAdminPrivilege(context, adminPrivileges)) return true;
  if (context.role === "guest") return false;
  if (context.delegation && !context.delegation.administer) return false;
  if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
  const svc = adminPrivileges?.();
  if (svc) {
    const scope = await svc.scopeForPrivileges(context, ["automation.connections.manage", "automation.flows.manage"]);
    return scope?.mode === "organization";
  }
  return false;
}

/**
 * Live caller access check for an outside connection or connector (fail-closed).
 * Guests are always refused; non-admins must hold live audience/user membership on an ENABLED
 * connection or connector and must not have a disabled/revoked link (`link.state === "off"`).
 */
export async function canAccessConnectionLive(
  context: ExecutionContext,
  connectionId: string,
  deps: OutsideRecordAccessDeps,
): Promise<boolean> {
  if (context.actor.kind === "system") return true;
  if (context.role === "guest") return false;
  if (await hasConnectionsAdminPrivilege(context, deps.adminPrivileges)) return true;
  if (!deps.automationRepository) return false;

  const uid = context.actor.id;
  // 1. Check X6 flow outside connections.
  const conn = await deps.automationRepository.connection(context.workspace, connectionId).catch(() => undefined);
  if (conn) {
    if (!conn.enabled) return false;
    if (conn.users.everyone || conn.users.people.includes(uid)) return true;
    if (conn.users.groups.length > 0 && deps.memberships?.groupsOf) {
      const groups = await deps.memberships.groupsOf(context.workspace, uid).catch((): string[] => []);
      if (conn.users.groups.some((g) => groups.includes(g))) return true;
    }
    return false;
  }

  // 2. Check X8 connectors (MCP / HTTP / A2A).
  const connector = await deps.automationRepository.connector(context.workspace, connectionId).catch(() => undefined);
  if (connector) {
    if (!connector.enabled) return false;
    const links = await deps.automationRepository.connectorLinks(context.workspace, { connector: connector.id }).catch(() => []);
    const personalLinks = links.filter((link) => link.kind === "personal" && link.person?.id === uid);
    if (personalLinks.some((link) => link.state === "off")) return false;

    // Personal connector: strictly limited to the person who added it.
    if (connector.addedBy) {
      return connector.addedBy.id === uid;
    }

    // Organization connector: MUST pass live `connector.audience` membership (stale personal links never grant access!).
    let inAudience = connector.audience.everyone || connector.audience.people.includes(uid);
    if (!inAudience && connector.audience.groups.length > 0 && deps.memberships?.groupsOf) {
      const groups = await deps.memberships.groupsOf(context.workspace, uid).catch((): string[] => []);
      inAudience = connector.audience.groups.some((g) => groups.includes(g));
    }
    return inAudience;
  }

  return false;
}

export async function isExternalReferenceReadableLive(
  context: ExecutionContext,
  ref: StoredExternalRecordReference,
  deps: OutsideRecordAccessDeps,
): Promise<boolean> {
  if (ref.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  if (context.role === "guest") return false;
  if (!(await canAccessConnectionLive(context, ref.connectionId, deps))) return false;
  if (ref.decisionId) {
    const decisionPort = deps.decisions?.();
    // Fail closed when ProjectRecordsPort is unavailable; never allow automation/connection admins to bypass private decision ACLs.
    if (!decisionPort) return false;
    const decision = await decisionPort.getDecision(context, ref.decisionId).catch(() => undefined);
    if (!decision) return false;
  }
  return true;
}

/**
 * Builds Automation's canonical `PassageSource` producing strictly schema-valid `kind: "outsideRecord"`
 * anchors (`{ kind: "outsideRecord", connectionId, recordId, field? }`) for external record references (Z.17 E.8, E.9).
 */
export function createOutsideRecordPassageSource(
  options: OutsideRecordPassageSourceOptions,
): IndexedSource {
  const { repository } = options;

  return {
    module: "automation",
    events: [TRACE_REFS_DRIVERS_EVENTS.externalRefObserved],

    async affected(event) {
      if (event.type !== TRACE_REFS_DRIVERS_EVENTS.externalRefObserved) return [];
      const data = event.data as { id?: string } | undefined;
      const id = data?.id ?? event.subject;
      return id ? [{ workspace: event.workspace, type: OUTSIDE_RECORD_ANCHOR_RESOURCE, id }] : [];
    },

    async existing(workspace, after, limit) {
      const all = await repository.listExternalReferences(workspace, { limit: 5000 });
      const ordered = [...all].sort((a, b) => a.id.localeCompare(b.id));
      const start = after ? ordered.findIndex((r) => r.id > after) : 0;
      const slice = start < 0 ? [] : ordered.slice(start, start + limit + 1);
      return {
        resources: slice.slice(0, limit).map((r) => ({ workspace, type: OUTSIDE_RECORD_ANCHOR_RESOURCE, id: r.id })),
        ...(slice.length > limit ? { nextCursor: slice[limit - 1].id } : {}),
      };
    },

    async read(resource) {
      if (resource.type !== OUTSIDE_RECORD_ANCHOR_RESOURCE || resource.source) return undefined;
      const stored = await repository.getExternalReference(resource.workspace, resource.id);
      if (!stored) return undefined;

      const anchor: OutsideRecordPassageAnchor = {
        kind: "outsideRecord",
        connectionId: stored.connectionId,
        recordId: stored.recordId,
        ...(stored.field ? { field: stored.field } : {}),
      };

      const statusLine = formatExternalStatusAsOf(stored);
      const summary = [
        stored.displayLabel,
        `${stored.systemName} ${stored.recordType} (${stored.recordId})`,
        stored.field ? `Field: ${stored.field}` : undefined,
        statusLine,
      ].filter((part): part is string => Boolean(part)).join(" — ");

      const passages: SourcePassage[] = [
        {
          key: stored.field ? `field:${stored.field}` : "record",
          field: "record",
          text: summary,
          language: "und",
          people: stored.createdBy ? [stored.createdBy] : [],
          anchor,
        },
      ];

      return {
        resource,
        places: [{ workspace: resource.workspace, type: "automation.connection", id: stored.connectionId }],
        passages,
        updatedAt: stored.updatedAt,
        revision: String(stored.updatedAt),
      };
    },

    async readableRevisions(context, resources, mode) {
      if (context.role === "guest" || context.actor.kind === "service") {
        return resources.map(() => undefined);
      }
      const out: (string | undefined)[] = [];
      const enabled = options.isOn ? await options.isOn(context.workspace) : true;
      const needsGrant = needsProductGrant(context);
      const registry = needsGrant ? options.capabilities?.() : undefined;
      for (const ref of resources) {
        if (!enabled || ref.type !== OUTSIDE_RECORD_ANCHOR_RESOURCE || ref.workspace !== context.workspace || ref.source) {
          out.push(undefined);
          continue;
        }
        const stored = await repository.getExternalReference(context.workspace, ref.id);
        if (!stored || !(await isExternalReferenceReadableLive(context, stored, options))) {
          out.push(undefined);
          continue;
        }
        if (needsGrant) {
          const admitted = registry
            ? await registry.admitRead(AUTOMATION_EXTERNAL_REF_CAPABILITIES.get, { id: ref.id }, context, mode)
            : false;
          if (!admitted) {
            out.push(undefined);
            continue;
          }
        }
        out.push(String(stored.updatedAt));
      }
      return out;
    },
  };
}

/**
 * Deterministic four-step live-rights resolver for `kind: "outsideRecord"` anchors (Z.17 E.8, E.9).
 * Re-checks live connection access FIRST before probing existence, failing closed with `unavailable/unreadable`
 * so unauthorized callers cannot distinguish private external references from nonexistent IDs.
 */
export function createOutsideRecordAnchorResolver(
  options: OutsideRecordAnchorResolverOptions,
): OutsideRecordAnchorResolver {
  const { repository } = options;

  return {
    async resolve(context, input) {
      const connectionId = input.connectionId.trim();
      const recordId = input.recordId.trim();
      const field = input.field?.trim() || undefined;

      const anchor: OutsideRecordPassageAnchor = {
        kind: "outsideRecord",
        connectionId,
        recordId,
        ...(field ? { field } : {}),
      };

      const canReadConnection = await canAccessConnectionLive(context, connectionId, options);
      const stored = canReadConnection
        ? await repository.findExternalReference(context.workspace, { connectionId, recordId, ...(field ? { field } : {}) })
        : undefined;
      const readable = Boolean(canReadConnection && (!stored || (await isExternalReferenceReadableLive(context, stored, options))));

      const pinned: PinnedAnchor = {
        resource: {
          workspace: context.workspace,
          type: OUTSIDE_RECORD_ANCHOR_RESOURCE,
          id: stored?.id ?? `${connectionId}:${recordId}`,
          source: { connection: connectionId, id: recordId },
        },
        anchor,
        ...(input.revision ? { revision: input.revision } : {}),
      };

      const resolution = await resolvePinnedAnchor(pinned, {
        canRead() {
          // Fail closed whenever connection access is denied so callers cannot probe private external records.
          return readable;
        },
        isDeleted() {
          return !stored;
        },
        async inspect() {
          if (!readable) return { exists: false, readable: false };
          if (!stored) return { exists: false, readable: true };
          const currentRevision = String(stored.updatedAt);
          const fieldMatches = !field || stored.field === field;
          return {
            exists: true,
            readable: true,
            currentRevision,
            structuralMatch: fieldMatches,
            textAtPinned: formatExternalStatusAsOf(stored),
            ...(field && !fieldMatches
              ? {
                  movedAnchor: {
                    kind: "outsideRecord" as const,
                    connectionId: stored.connectionId,
                    recordId: stored.recordId,
                    ...(stored.field ? { field: stored.field } : {}),
                  },
                }
              : {}),
          };
        },
      });

      return {
        resolution,
        ...(readable && stored ? { reference: stored } : {}),
      };
    },
  };
}
