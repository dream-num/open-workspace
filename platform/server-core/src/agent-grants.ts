import { AsyncLocalStorage } from "node:async_hooks";
import type { CapabilityAct, CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GrantItem } from "@open-workspace/core/grant";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "./authorization.ts";
import type { ResourceUse } from "./capabilities.ts";

/** The projection of the AP1 repository needed by admission. */
export interface GrantStore {
  grantItemsOf(person: string, workspace: string, app: string): Promise<GrantItem[]>;
  touchGrantItem(id: string, at: number): Promise<boolean>;
  atomically<T>(work: (store: GrantStore) => Promise<T>): Promise<T>;
}

export interface AgentResources {
  covers: NonNullable<Authorization["grantCovers"]>;
  /** Temporary bindings for AP1 acts whose capability implementations still check access inline. */
  targets(definition: CapabilityDefinition, resourceKind: string, input: Record<string, unknown>, context: ExecutionContext): { targets: ResourceRef[]; uses: ResourceUse[] } | undefined;
}

export const missingGrant = (act?: string) => new WorkspaceError("forbidden", act ? "Approve the " + act + " act on this resource for the app." : "Approve this act on this resource for the app.",
  { detail: { resolution: "approve_yourself", ...(act && { act }) } });

/** Stored with the task principal. Only identifiers and the actions to recheck are retained. */
export interface TaskReach {
  capability: string;
  confirmedInput?: string;
  /** Which conditions applied when the capability was called. */
  conditions?: Record<string, boolean>;
  channel: ExecutionContext["channel"];
  items: readonly string[];
  uses: ResourceUse[];
  targets: ResourceRef[];
}

export const approval = Symbol("confirmed agent call");
export const admittedReach = Symbol("admitted task reach");
export const itemCeiling = Symbol("grant items available when work started");
export type GrantContext = ExecutionContext & { [approval]?: string; [itemCeiling]?: readonly string[]; [admittedReach]?: TaskReach };

/** A worker may reconstruct its context for the next step. It still acts under the same identity and ceiling. */
export const taskPrincipal = new AsyncLocalStorage<GrantContext>();

export function withinTask(caller: GrantContext): GrantContext {
  const task = taskPrincipal.getStore();
  if (!task) return caller;
  if (task.workspace !== caller.workspace || task.actor.id !== caller.actor.id || task.actor.kind !== caller.actor.kind
    || task.actor.agent?.id !== caller.actor.agent?.id || task.delegation?.grant !== caller.delegation?.grant) throw missingGrant();
  return { ...caller, scopes: caller.scopes.filter(scope => task.scopes.includes(scope)), [itemCeiling]: task[itemCeiling], [admittedReach]: caller[admittedReach] ?? task[admittedReach] };
}

function sameResource(a: ResourceRef, b: ResourceRef) {
  return a.workspace === b.workspace && a.type === b.type && a.id === b.id
    && a.source?.connection === b.source?.connection && a.source?.id === b.source?.id;
}

/** Service accounts have resource ACLs, without delegation items. Pin the targets and actions admitted at enqueue. */
export function checkServiceTaskTargets(targets: ResourceRef[], uses: ResourceUse[]) {
  const task = taskPrincipal.getStore();
  if (task?.actor.kind !== "service") return;
  const reach = task[admittedReach];
  if (!targets.every(target => reach?.targets.some(original => sameResource(original, target)))
    || !uses.every(use => reach?.uses.some(original => original.action === use.action && sameResource(original.resource, use.resource)))) {
    throw new WorkspaceError("forbidden", "This resource or action was outside the service account's task when it was queued.", { detail: { resolution: "ask_resource_owner" } });
  }
}

export async function currentItems(store: GrantStore, context: GrantContext, at: number) {
  const app = context.delegation;
  if (!app) return [];
  const items = await store.grantItemsOf(context.actor.id, context.workspace, app.client);
  return items.filter(item => item.grant === app.grant && item.revokedAt === undefined && (item.expiresAt === undefined || item.expiresAt > at)
    && (!context[itemCeiling] || context[itemCeiling].includes(item.id)));
}

/** Every target must be covered. A check, preview, saved result or enqueue never consumes a single use. */
export async function checkItems(store: GrantStore | undefined, covers: AgentResources["covers"] | undefined, context: GrantContext,
  acts: readonly CapabilityAct[], targets: ResourceRef[], clock: () => number, consume: boolean) {
  if (!acts.length) return;
  if (!store || !covers) throw missingGrant(acts[0].act);
  const items = await currentItems(store, context, clock());
  const used = new Map<string, Set<string>>();
  for (const { act, resource } of acts) {
    const matching = targets.filter(target => target.type === resource);
    if (!matching.length) throw missingGrant(act);
    for (const target of matching) {
      let found: GrantItem | undefined;
      for (const item of items) {
        if (!item.confirm && item.audience === undefined && await covers(context, item, context.workspace, act, target)) {
          found = item;
          break;
        }
      }
      if (!found) throw missingGrant(act);
      const required = used.get(found.id) ?? new Set<string>();
      required.add(act);
      used.set(found.id, required);
    }
  }
  if (consume) await store.atomically(async transaction => {
    // Lock each item through the update, then check for concurrent narrowing. A refusal rolls back every touch.
    for (const id of [...used.keys()].sort()) {
      if (!await transaction.touchGrantItem(id, clock())) throw missingGrant([...used.get(id)!][0]);
    }
    const app = context.delegation!;
    const locked = await transaction.grantItemsOf(context.actor.id, context.workspace, app.client);
    for (const [id, required] of used) {
      const item = locked.find(entry => entry.id === id && entry.grant === app.grant);
      for (const act of required) {
        if (!item || item.confirm || !item.acts.includes(act)) throw missingGrant(act);
      }
    }
  });
}
