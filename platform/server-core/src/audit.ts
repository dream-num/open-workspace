import type { Delegation } from "@open-workspace/core/api";
import type { Actor, ExecutionContext } from "@open-workspace/core/context";
import type { ErrorCode } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * The audit log (W7, decision 0021): one record for every command run through the capability pipeline and every
 * call it refused, with who, through what, as part of which request and chain, and how it ended. It says what was
 * done and not what was read or written: content stays where it is kept. An organization's administrators read
 * their organization's records in Admin.
 */

export interface AuditRecord {
  id: string;
  workspace: string;
  at: number;
  actor: Actor;
  channel: ExecutionContext["channel"];
  capability: string;
  /** `done`, or the code it was refused with. */
  outcome: "done" | ErrorCode;
  requestId: string;
  correlationId?: string;
  taskId?: string;
  /** The app the call came through, when an app acted for the actor (AG-03). */
  delegation?: Delegation;
  /** Service and resource identifiers for this operation. Content and credentials stay out of the audit. */
  operation?: {
    /** This agent call still relies on scopes because its capability has no acts declaration. */
    scopeFallback?: true;
    service?: string;
    onBehalfOf?: string;
    parent?: ResourceRef;
    resource?: ResourceRef;
    resourceRevision?: number;
    model?: string;
    /** Identifiers of the declared use and the resolved engine and connection. */
    use?: string;
    engine?: string;
    connection?: string;
    /** Duration and terminal state of a measured operation. */
    seconds?: number;
    ending?: string;
    /** For a residency check that refused: what was about to be done with the data, and where (region.ts). */
    residency?: { action: "store" | "process" | "send"; organizationRegion: string; region?: string; destination?: string };
    /** For something handed from one owner to another (ENT-014): whose it was and whose it became, by their ids. */
    handover?: { from: string; to: string };
    /** For a call a person's agent was refused or asked about: the rule of the agent's that decided, and who set it (decision 0042). */
    rule?: { key: string; level: string; decision: "forbidden" | "ask" };
    /**
     * For a machine joining, leaving or removed from the cluster (N2): which machine, what it asked to run, where it
     * called from, and for a refused join, why (`JoinRefusal` in platform/core/src/cluster.ts).
     */
    cluster?: { node?: string; name?: string; roles?: string[]; from?: string; refusal?: string; token?: string };
    /**
     * For protected content and approved browsers (ENT-027): the browser key's thumbprint, whether it is bound to
     * hardware, the address the request came from, and why it was refused. Never key material or a proof.
     */
    browser?: { key?: string; hardware?: boolean; address?: string; reason?: string; use?: string };
  };
}

export interface AuditFilter {
  workspace: string;
  actor?: string;
  capability?: string;
  outcome?: string;
  /** Records whose capability starts with this, such as `drive.` or `drive.admin.`: a kind of action (ENT-015). */
  kind?: string;
  /** Records about this resource, by its id: `operation.resource.id` (ENT-015). */
  resource?: string;
  /** Records at or after this time, in milliseconds since 1970 (ENT-015). */
  from?: number;
  /** Records before this time, in milliseconds since 1970 (ENT-015). */
  to?: number;
  /** Only records before this one, for the next page. */
  before?: string;
  limit: number;
}

export interface AuditRepository {
  add(record: AuditRecord, options?: { ifAbsent?: boolean }): Promise<void>;
  /** Newest first. */
  list(filter: AuditFilter): Promise<AuditRecord[]>;
  atomically<T>(change: (store: AuditRepository) => Promise<T>): Promise<T>;
}

export const AUDIT_LOG = token<AuditRepository>("workspace.audit", "the audit log");

export function memoryAudit(): AuditRepository {
  let records: AuditRecord[] = [];
  const store: AuditRepository = {
    async add(record, options) {
      if (!options?.ifAbsent || !records.some(row => row.id === record.id)) records.push(structuredClone(record));
    },
    async list({ workspace, actor, capability, outcome, kind, resource, from, to, before, limit }) {
      const mine = records.filter((record) => record.workspace === workspace && (!actor || record.actor.id === actor)
        && (!capability || record.capability === capability) && (!outcome || record.outcome === outcome)
        && (!kind || record.capability.startsWith(kind)) && (!resource || record.operation?.resource?.id === resource)
        && (from === undefined || record.at >= from) && (to === undefined || record.at < to));
      const end = before === undefined ? mine.length : mine.findIndex((record) => record.id === before);
      return mine.slice(0, end < 0 ? mine.length : end).reverse().slice(0, limit).map((record) => structuredClone(record));
    },
    async atomically(change) {
      const before = structuredClone(records);
      try { return await change(store); } catch (error) { records = before; throw error; }
    },
  };
  return store;
}
