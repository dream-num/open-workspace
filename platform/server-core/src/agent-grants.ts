import { AsyncLocalStorage } from "node:async_hooks";
import type { CapabilityAct, CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { itemAllows, type GrantItem } from "@open-workspace/core/grant";
import type { TaskReach } from "@open-workspace/core/task";
export type { TaskReach } from "@open-workspace/core/task";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "./authorization.ts";
import type { ResourceUse } from "./capabilities.ts";
import { fingerprintOf } from "./idempotency.ts";

/** The current operation can also present its ancestor's receipt on verified targets. */
export interface GrantReceiptScope { root?: string; inheritedOperation?: string }

/** The projection of the AP1 repository needed by admission. */
export interface GrantStore {
  items(context: ExecutionContext, at: number, operation?: string, receipt?: GrantReceiptScope): Promise<GrantItem[]>;
  consume(context: ExecutionContext, at: number, items: ReadonlyMap<string, Set<string>>, operation: string, receipt?: GrantReceiptScope): Promise<void>;
  bindTask(grant: string, operation: string, task: string): Promise<void>;
}

export interface AgentResources {
  /** Whether the recipients named by this input are within the item's audience. Unknown recipients refuse a restricted item. */
  audience?(capability: string, input: Record<string, unknown>, workspace: string, audience: NonNullable<GrantItem["audience"]>): Promise<boolean>;
  covers: NonNullable<Authorization["grantCovers"]>;
  /** Temporary bindings for AP1 acts whose capability implementations still check access inline. */
  targets(definition: CapabilityDefinition, resourceKind: string, input: Record<string, unknown>, context: ExecutionContext): ResolvedResources | undefined;
}

/** The resources acted on and the access checks the module delegates to Authorization. */
export interface ResolvedResources { targets: ResourceRef[]; uses: ResourceUse[] }

export const missingGrant = (act?: string) => new WorkspaceError("forbidden", act ? "Approve the " + act + " act on this resource for the app." : "Approve this act on this resource for the app.",
  { detail: { resolution: "approve_yourself", ...(act && { act }) } });

export function taskAuthorityLost(kind: ExecutionContext["actor"]["kind"]) {
  return kind === "service" ? new WorkspaceError("forbidden", "This task no longer has its service account's authority.", { detail: { resolution: "ask_admin" } }) : missingGrant();
}

export const approval = Symbol("confirmed agent call");
export const inPerson = Symbol("asked by the person themselves");
/** A call its module asks its person about whatever the rules say, as Copilot's proposals are (AP3). */
export const forcedAsk = Symbol("asked first by its module");
/** The approved plan an administrator's own agent makes its administration acts under (section 13.1). */
export const planOf = Symbol("the approved plan a call is part of");
/** A person's conversation with their own Workspace Agent, there and then: where its administrator's answer 22 holds. */
export const ownConversation = Symbol("in a conversation with its person");
/** Server-only propagation of a verified `isInOwnConversation` call across an internal synchronous Office headless queue wrapper. */
export const queuedOwnConversation = Symbol("queued from verified own conversation");
export const admittedReach = Symbol("admitted task reach");
export const itemCeiling = Symbol("grant items available when work started");
export type ActTargets = { act: string; resource: string; ids: string[] };
export const boundTargets = Symbol("targets of each selected act");
export const receiptRoot = Symbol("root of this queued use");
export type GrantContext = ExecutionContext & { [boundTargets]?: ActTargets[]; [receiptRoot]?: { id: string; reach: TaskReach; descendant: boolean }; [approval]?: string; [inPerson]?: true; [forcedAsk]?: { because: string; rule?: { key: string; level: string }; title?: string; request?: string }; [planOf]?: { request: string; index: number }; [ownConversation]?: true; [queuedOwnConversation]?: true; [itemCeiling]?: readonly string[]; [admittedReach]?: TaskReach };

/** A worker may reconstruct its context for the next step. It still acts under the same identity and ceiling. */
export const taskPrincipal = new AsyncLocalStorage<GrantContext>();

export function withinTask(caller: GrantContext): GrantContext {
  const task = taskPrincipal.getStore();
  if (!task) return caller;
  // The workspace's own part of a task, delivering a notice for example, is done as the workspace: a module chose
  // that context, it carries nobody's access, and it is not the task's principal acting under another name.
  if (caller.actor.kind === "system" && !caller.delegation) return caller;
  // Work an app started is the app's work to its end: a step that names no app runs under the task's delegation,
  // and is checked as the app, instead of being refused for naming none or let through as the person.
  if (!caller.delegation && task.delegation && task.workspace === caller.workspace && task.actor.id === caller.actor.id) caller = { ...caller, delegation: task.delegation };
  if (task.workspace !== caller.workspace || task.actor.id !== caller.actor.id || task.actor.kind !== caller.actor.kind
    || (task.actor.agent?.id !== caller.actor.agent?.id && (task.actor.kind !== "person" || task.actor.agent)) || task.delegation?.grant !== caller.delegation?.grant
    || task.delegation?.task !== caller.delegation?.task) throw taskAuthorityLost(task.actor.kind);
  return { ...caller, scopes: caller.scopes.filter(scope => task.scopes.includes(scope)),
    [boundTargets]: caller[admittedReach] ? caller[boundTargets] : task[boundTargets],
    [receiptRoot]: task[receiptRoot], [itemCeiling]: task[itemCeiling], [admittedReach]: caller[admittedReach] ?? task[admittedReach] };
}

export function sameResource(a: ResourceRef, b: ResourceRef) {
  return a.workspace === b.workspace && a.type === b.type && a.id === b.id
    && a.source?.connection === b.source?.connection && a.source?.id === b.source?.id;
}

/** Service accounts have resource ACLs, without delegation items. Pin the targets and actions admitted at enqueue. */
export function checkServiceTaskTargets(capability: string, input: unknown, acts: CapabilityAct[], targets: ResourceRef[], uses: ResourceUse[]) {
  const task = taskPrincipal.getStore();
  if (task?.actor.kind !== "service") return;
  const reach = task[admittedReach];
  // A task a module queued itself, such as a scheduled report, was not admitted as one capability's call and has
  // nothing pinned: each call it makes is checked against the service account's own access, as any call is.
  if (!reach) return;
  // A create has no target ID yet. Office checks the parent both when queuing and when creating the file.
  const repeatsCreate = acts.every(act => act.act === "create") && reach?.operation?.fingerprint === fingerprintOf(capability, input);
  if ((!repeatsCreate && acts.some(act => !targets.some(target => target.type === act.resource)))
    || !targets.every(target => reach?.targets.some(original => sameResource(original, target)))
    || !uses.every(use => reach?.uses.some(original => original.action === use.action && sameResource(original.resource, use.resource)))) {
    throw new WorkspaceError("forbidden", "This resource or action was outside the service account's task when it was queued.", { detail: { resolution: "ask_resource_owner" } });
  }
}

export async function currentItems(store: GrantStore, context: GrantContext, at: number, operation?: string, receipt?: GrantReceiptScope) {
  const items = await store.items(context, at, operation, receipt);
  return items.filter(item => !context[itemCeiling] || context[itemCeiling].includes(item.id));
}

/**
 * Whether one item lets this act on this target: not to be confirmed, the act on the kind, in force at `now`, in the
 * organization, within an audience `audience` accepts, and on the target itself or on what holds it (`covers`, by
 * placement). The one test of an item: the pipeline's check of a call, Identity's first consent of a mention and
 * Automation's dispatch of it all ask it, so that they cannot differ (AGP-021, AGP-022).
 */
export async function itemCovers(item: GrantItem, act: string, kind: string, target: ResourceRef | undefined, check: {
  now: number; workspace: string; audience(audience: NonNullable<GrantItem["audience"]>): boolean | Promise<boolean>;
  covers?(item: GrantItem, act: string, target: ResourceRef): Promise<boolean>;
}): Promise<boolean> {
  if (item.confirm || !itemAllows(item, act, kind) || item.revokedAt !== undefined || (item.expiresAt !== undefined && item.expiresAt <= check.now)) return false;
  if (item.audience !== undefined && !await check.audience(item.audience)) return false;
  if (target && target.workspace !== check.workspace) return false;
  return item.resource.id === undefined || Boolean(target && (item.resource.id === target.id || await check.covers?.(item, act, target)));
}

/** Every target must be covered. A check, preview, saved result or enqueue never consumes a single use. Answers the items that cover the call. */
export async function checkItems(store: GrantStore | undefined, covers: AgentResources["covers"] | undefined, context: GrantContext,
  acts: readonly CapabilityAct[], targets: ResourceRef[], clock: () => number, consume: boolean, operation?: string,
  audience?: (audience: NonNullable<GrantItem["audience"]>) => Promise<boolean>) {
  if (!acts.length) return [];
  if (!store) throw missingGrant(acts[0].act);
  const root = context[receiptRoot];
  // Only a descendant may present the original operation for a different call. Its verified targets must still fit.
  const inherited = root?.descendant && targets.length > 0
    && acts.every(act => targets.some(target => target.type === act.resource))
    && targets.every(target => root.reach.targets.some(original => sameResource(original, target)));
  const receipt = { root: root?.id ?? context.taskId, inheritedOperation: inherited ? root.reach.operation?.key : undefined };
  const items = await currentItems(store, context, clock(), operation, receipt);
  const used = new Map<string, Set<string>>();
  for (const { act, resource, reaches } of acts) {
    const bindings = context[boundTargets];
    const ids = bindings?.filter(binding => binding.act === act && binding.resource === resource).flatMap(binding => binding.ids);
    const collection = bindings?.some(binding => binding.act === act && binding.resource === resource && !binding.ids.length);
    const matching = collection ? [] : targets.filter(target => target.type === resource && (!ids || ids.includes(target.id)));
    // With no verified target only an item covering the entire kind is sufficient.
    for (const target of matching.length ? matching : [undefined]) {
      let found: GrantItem | undefined;
      for (const item of items) {
        // An item limited to an audience covers an act that reaches people, and only those it names.
        if (await itemCovers(item, act, resource, target, { now: clock(), workspace: context.workspace,
          audience: async limit => Boolean(reaches?.includes("people") && await audience?.(limit)),
          covers: covers && ((each, act, target) => covers(context, each, context.workspace, act, target)) })) {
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
  if (consume) await store.consume(context, clock(), used, operation!, receipt);
  return [...used.keys()];
}
