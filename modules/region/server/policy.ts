import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ConfigLayer } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ProviderPlacement, RegionPolicyService, ResidencyAction, ResidencyDecision, ResidencyTarget } from "@open-workspace/server-core/region";
import { migrationFreezes, type MigrationRecord, type RegionRepository } from "./repository.ts";

/*
 * The residency check (GLB-056, GLB-057). An organization belongs to one region. Its own region is always allowed
 * for storing and processing; a policy says what else is, separately for storing, for processing and for sending
 * out. The policy is three settings of the configuration service, each a limit: the deployment sets one, an
 * organization may only shorten it, and the value in effect is what both allow. A setting nobody set limits
 * nothing, which is what a deployment of one machine needs.
 *
 * The check is asked at the moment of the operation and answers before anything runs. It never answers yes because
 * it could not find out: a store that does not answer, an organization whose region nobody registered and a move
 * in its cut-over each stop the work, with the reason.
 */

/** The id a refusal is recorded under in the audit log: the capability that asks the same question. */
export const RESIDENCY_CHECK = "region.residency.check";

export const policyKeys = { store: "region.storeRegions", process: "region.processRegions", send: "region.sendDestinations" } as const satisfies Record<ResidencyAction, string>;

/** A region's id: lower-case letters, digits and hyphens, so that it is never mistaken for a host name. */
export const REGION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A host a policy allows data to be sent to: a name with a dot, and `*.` in front for every name under it. */
export const HOST_ENTRY = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** One line of a policy as it is in effect for an organization. */
export interface PolicyLine {
  /** Whether anything limits the action. Not limited: any region or destination passes. */
  limited: boolean;
  /** What is allowed besides the organization's own region. */
  permitted: string[];
  /** Where the value in effect comes from. */
  source: ConfigLayer;
}
export type ResidencyPolicy = Record<ResidencyAction, PolicyLine>;

const verbs: Record<ResidencyAction, string> = { store: "stored", process: "processed", send: "sent" };

/** The host of a destination, given as a host or as an address. */
export function hostOf(destination: string): string {
  const text = destination.trim().toLowerCase();
  try { return new URL(text.includes("://") ? text : `https://${text}`).hostname; } catch { return text; }
}
const hostAllowed = (host: string, entries: string[]) => entries.some((entry) =>
  entry.startsWith("*.") ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1 : entry === host);

export interface Residency extends RegionPolicyService {
  /** The deployment's own home region id. */
  homeRegion(): string;
  /** The effective region for a workspace or a specific department/OU inside it (walking ancestors to org root). */
  effectiveRegionOf(workspace: string, target?: { departmentId?: string; userId?: string }): Promise<string>;
  /** The policy in effect for an organization. */
  policyOf(workspace: string): Promise<ResidencyPolicy>;
  /** Every provider the modules declared, for one organization. A source that fails is said to have failed. */
  providers(workspace: string): Promise<{ module: string; providers: ProviderPlacement[]; failed?: string }[]>;
}

export function createResidency(options: {
  repository: RegionRepository;
  configuration: ConfigurationService;
  audit?: AuditRepository;
  /** The deployment's own region. */
  home: string;
  /** Optional memberships port to resolve department/OU ancestor chains for department-level residency (BP38). */
  memberships?: () => Memberships | undefined;
  /** Puts right a move whose task ended without it, and answers it as it is then. */
  settle?(migration: MigrationRecord): Promise<MigrationRecord>;
  now?(): number;
}): Residency {
  const { repository, configuration, audit, home, memberships } = options;
  const now = options.now ?? Date.now;
  const sources = new Map<string, (workspace: string) => Promise<ProviderPlacement[]>>();
  // A refusal is recorded whatever becomes of the caller's own change: made here, outside every transaction, the
  // write does not join one that the refusal is about to undo.
  const apart = AsyncResource.bind((work: () => Promise<void>) => work());

  async function policyOf(workspace: string): Promise<ResidencyPolicy> {
    const line = async (action: ResidencyAction): Promise<PolicyLine> => {
      const setting = await configuration.resolve(policyKeys[action], { organization: workspace });
      const value = setting.value as string[] | undefined;
      return { limited: value !== undefined, permitted: value ?? [], source: setting.source };
    };
    return { store: await line("store"), process: await line("process"), send: await line("send") };
  }

  async function effectiveRegionOf(workspace: string, target?: { departmentId?: string; userId?: string }): Promise<string> {
    if (target?.departmentId || target?.userId) {
      const chain = await memberships?.()?.departmentChain?.(workspace, {
        ...(target.departmentId ? { department: target.departmentId } : {}),
        ...(target.userId ? { user: target.userId } : {}),
      }).catch(() => undefined);
      const ids = chain?.length ? [...chain].reverse() : (target.departmentId ? [target.departmentId] : []);
      for (const deptId of ids) {
        const override = await repository.departmentAssignment(workspace, deptId);
        if (override) return override.region;
      }
    }
    return (await repository.assignment(workspace))?.region ?? home;
  }

  async function decided(context: ExecutionContext, action: ResidencyAction, target: ResidencyTarget): Promise<ResidencyDecision> {
    const workspace = context.workspace;
    const organizationRegion = await effectiveRegionOf(workspace, target.departmentId ? { departmentId: target.departmentId } : undefined);
    const destination = target.destination?.trim() ? hostOf(target.destination) : undefined;
    // Without a region of its own, what stores or processes is this deployment.
    const region = target.region?.trim().toLowerCase() || (action === "send" ? undefined : home);
    const facts = { action, organizationRegion, ...(region ? { region } : {}), ...(destination ? { destination } : {}) };
    const refuse = (code: "forbidden" | "unavailable", reason: string, more: Partial<ResidencyDecision> = {}): ResidencyDecision =>
      ({ allowed: false, limited: true, ...facts, ...more, code, reason });

    // An organization whose region this deployment does not know: an upgrade taken back, or a row nobody registered.
    if (organizationRegion !== home && !await repository.region(organizationRegion)) {
      return refuse("unavailable", `This organization belongs to region ${organizationRegion}, which this deployment does not know. Nothing is done with its data until an operator registers the region.`);
    }
    let moving = await repository.activeMigration(workspace);
    if (moving && migrationFreezes(moving.state) && options.settle) moving = await options.settle(moving);
    if (moving && migrationFreezes(moving.state)) {
      return refuse("unavailable", `This organization is being moved to region ${moving.target}. Nothing of it is stored, processed or sent until the switch has ended.`);
    }

    const line = (await policyOf(workspace))[action];
    const limits = { limited: line.limited, ...(line.limited ? { permitted: line.permitted } : {}) };
    if (action === "send") {
      if (!line.limited) return { allowed: true, ...facts, ...limits };
      if (region && (region === organizationRegion || line.permitted.includes(region))) return { allowed: true, ...facts, ...limits };
      if (destination && hostAllowed(destination, line.permitted.filter((entry) => entry.includes(".")))) return { allowed: true, ...facts, ...limits };
      if (!region && !destination) {
        return refuse("forbidden", "Nothing says where this would send the organization's data, and its residency policy limits where data may be sent.", limits);
      }
      return refuse("forbidden", `This organization's data may not be sent to ${destination ?? `region ${region}`}. Its residency policy allows ${line.permitted.length ? line.permitted.join(", ") : "no outside destination"}.`, limits);
    }
    if (region === organizationRegion) return { allowed: true, ...facts, ...limits };
    // The organization lives elsewhere: what this deployment kept of it would be a second home.
    if (region === home) {
      return refuse("forbidden", `This organization's data lives in region ${organizationRegion}, and this deployment is region ${home}. Nothing of it is ${verbs[action]} here.`, limits);
    }
    if (!line.limited || line.permitted.includes(region!)) return { allowed: true, ...facts, ...limits };
    const besides = line.permitted.filter((entry) => entry !== organizationRegion);
    return refuse("forbidden", `This organization's data may not be ${verbs[action]} in region ${region}. Its residency policy allows its own region, ${organizationRegion}${besides.length ? `, and ${besides.join(", ")}` : ", and no other"}.`, limits);
  }

  /** The decision, or the refusal the check answers when it cannot be made at all. */
  async function decide(context: ExecutionContext, action: ResidencyAction, target: ResidencyTarget): Promise<ResidencyDecision> {
    try {
      return await decided(context, action, target);
    } catch (error) {
      const reason = isWorkspaceError(error) || error instanceof Error ? error.message : String(error);
      return {
        allowed: false, action, organizationRegion: "unknown", limited: true, code: "unavailable",
        reason: `Where this organization's data may be ${verbs[action]} could not be checked, so the work stops: ${reason}`,
      };
    }
  }

  async function record(context: ExecutionContext, target: ResidencyTarget, decision: ResidencyDecision) {
    if (!audit) return;
    const written = apart(() => audit.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: RESIDENCY_CHECK, outcome: decision.code!,
      requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.taskId ? { taskId: context.taskId } : {}),
      ...(context.delegation ? { delegation: context.delegation } : {}),
      operation: {
        service: target.service, ...(target.resources?.[0] ? { resource: target.resources[0] } : {}),
        residency: {
          action: decision.action, organizationRegion: decision.organizationRegion,
          ...(decision.region ? { region: decision.region } : {}), ...(decision.destination ? { destination: decision.destination } : {}),
        },
      },
    // The work is refused either way; a record that could not be written does not let it through.
    })).catch(() => undefined);
    // Inside a caller's transaction on SQLite the record can only be written once that transaction has ended, so
    // the refusal does not wait for it longer than a moment.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([written, new Promise<void>((resolve) => { timer = setTimeout(resolve, 250); })]);
    clearTimeout(timer);
  }

  return {
    homeRegion: () => home,
    effectiveRegionOf,
    policyOf,
    decide,
    async check(context, action, target) {
      const decision = await decide(context, action, target);
      if (decision.allowed) return;
      await record(context, target, decision);
      const { code, reason, ...detail } = decision;
      throw new WorkspaceError(code!, reason!, code === "unavailable"
        ? { detail, retryable: true, retryAfter: 30, hint: "Try again shortly. `region.assignment.get` says where the organization stands.", hintCapabilities: ["region.assignment.get"] }
        : { detail, retryable: false, hint: "`region.assignment.get` says which regions and destinations the organization's policy allows; its administrators change the policy in Admin.", hintCapabilities: ["region.assignment.get"] });
    },
    async regionOf(workspace) { return (await repository.assignment(workspace))?.region ?? home; },
    async regionInfo(workspace) {
      const id = (await repository.assignment(workspace))?.region ?? home;
      const reg = await repository.region(id);
      return { id, ...(reg?.name ? { name: reg.name } : {}), ...(reg?.place ? { place: reg.place } : {}) };
    },
    declareProviders(module, source) {
      if (sources.has(module)) throw new Error(`${module} declared its providers' regions twice.`);
      sources.set(module, source);
    },
    async providers(workspace) {
      return Promise.all([...sources].map(async ([module, source]) => {
        try { return { module, providers: await source(workspace) }; } catch (error) { return { module, providers: [], failed: error instanceof Error ? error.message : String(error) }; }
      }));
    },
  };
}
