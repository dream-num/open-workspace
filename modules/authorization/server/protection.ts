import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  BOUND_CREDENTIAL_MS, DEFAULT_PROTECTION, EXPORT_VERIFICATION_MS, PROTECTED_OPENED, PROTECTED_REASON, PROTECTED_REFUSED, protectionCapabilities, protectionEvent,
  type BrowserView, type ContentUse, type ProtectedPlace, type ProtectedRefusal, type ProtectionSetting,
} from "@open-workspace/core/protection";
import type { AccessReason } from "@open-workspace/core/operations";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Authorization, Placement, ResourceResolver } from "@open-workspace/server-core/authorization";
import type { BrowserKeys, PlaceRef } from "@open-workspace/server-core/browsers";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { AccessRepository, ProtectionRow } from "./repository.ts";

/*
 * Protection as a policy extension (EN2, AUTH-12, decision 0044). A protected place, a Team Drive, a folder or a file,
 * adds one condition to every grant on what is under it: its content reaches a request only from a browser of the
 * person's that an approver approved for the place, with a proof of the browser's key from the last five minutes, a
 * WebAuthn check within the protection's interval for a key not bound to hardware, and, for an export that asks for
 * it, one just now. Who may read stays the grants' answer; protection only adds where from.
 *
 * Every module that serves content asks `protect` after `check`, with what the content is for, so the page's routes,
 * downloads, exports, previews and the collaboration connection are held by this one condition. Everything else is
 * refused with "protected: open it in an approved browser": programs over MCP and the command line, apps, a person's
 * agent, Copilot, model calls, the index, covers, sites, mail and notifications, because none of them carries a
 * browser's proof (contextFor puts one only on the page's own requests). Names stay in lists: only content is held.
 *
 * Approvers approve within their places: the organization's administrators everywhere, a Team Drive's managers in
 * their Drives where the protection lets managers approve. An administrator revokes a browser altogether; a manager
 * only its approvals for their Drives (EAT-12).
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const placeKey = (place: { type: string; id: string }) => `${place.type}:${place.id}`;
const systemContext = (workspace: string): ExecutionContext =>
  ({ workspace, actor: { id: "system", name: "Open Workspace", kind: "system" }, scopes: [], channel: "page", requestId: randomUUID() });

export interface ProtectionOptions {
  repository: AccessRepository;
  service: Authorization;
  browsers?: BrowserKeys;
  audit?: AuditRepository;
  events?: Events;
  now?(): number;
}

/** Why a request is refused protected content: what it lacks, and the words for it. */
interface Lack { need: ProtectedRefusal["need"]; message: string }

export function protectionOf(options: ProtectionOptions) {
  const { repository, service } = options;
  const now = options.now ?? Date.now;
  const resolvers = new Map<string, ResourceResolver>();

  async function placementOf(workspace: string, resource: { type: string; id: string }, context?: ExecutionContext): Promise<Placement | undefined> {
    const resolver = resolvers.get(resource.type);
    if (!resolver) return undefined;
    return (await resolver.resolve(workspace, [resource.id], context ?? systemContext(workspace))).get(resource.id);
  }
  /** The resource, the folders above it and its Drive, nearest first. */
  const chainOf = (id: string, placement: Placement) => [...new Set([id, ...placement.parents, ...(placement.boundary ? [placement.boundary.id] : [])])];

  async function protectedPlaces(workspace: string, resource: ResourceRef | { type: string; id: string }, context?: ExecutionContext): Promise<ProtectedPlace[]> {
    const placement = await placementOf(workspace, resource, context);
    if (!placement) return [];
    const chain = chainOf(resource.id, placement);
    const found = await repository.protections(workspace, resource.type, chain);
    return chain.map((id) => found.find((entry) => entry.id === id)).filter((entry): entry is ProtectionRow => Boolean(entry));
  }

  async function protectedAmong(workspace: string, type: string, placements: Map<string, Placement>): Promise<Set<string>> {
    const among = new Set<string>();
    if (!placements.size) return among;
    // A single entry needs only its ancestors. Keep full catalog reads independent of tree depth.
    if (placements.size === 1) {
      for (const [id, placement] of placements) {
        if ((await repository.protections(workspace, type, chainOf(id, placement))).length) among.add(id);
      }
      return among;
    }
    const all = new Set((await repository.protections(workspace, type)).map((entry) => entry.id));
    if (!all.size) return among;
    for (const [id, placement] of placements) if (chainOf(id, placement).some((entry) => all.has(entry))) among.add(id);
    return among;
  }

  /** What the request lacks to reach content under these places, or nothing. */
  async function lack(context: ExecutionContext, places: ProtectedPlace[], use: ContentUse): Promise<Lack | undefined> {
    const browser = context.browser;
    if (!browser || context.channel !== "page" || context.actor.kind !== "person" || context.actor.agent || context.delegation) {
      return { need: "browser", message: PROTECTED_REASON };
    }
    const standing = await options.browsers?.standing(context.actor.id, browser.key);
    if (!standing) return { need: "approval", message: `${PROTECTED_REASON}: this browser is not approved, or it was revoked.` };
    const at = now();
    for (const place of places) {
      const approved = standing.approvals.some((entry) => entry.workspace === context.workspace && entry.place.type === place.type && entry.place.id === place.id
        && entry.state === "approved" && (entry.expiresAt ?? 0) > at);
      if (!approved) return { need: "approval", message: `${PROTECTED_REASON}: this browser is not approved for it. Ask for approval in this browser.` };
    }
    if (at - Math.max(browser.provedAt, standing.provedAt) > BOUND_CREDENTIAL_MS) {
      return { need: "proof", message: `${PROTECTED_REASON}: this browser's proof ran out.` };
    }
    if (!standing.hardware) {
      const interval = Math.min(...places.map((place) => place.reverifyHours)) * HOUR;
      if (at - standing.verifiedAt > interval) return { need: "verification", message: `${PROTECTED_REASON}: verify again with your security key or your device's lock.` };
    }
    if (use === "export" && places.some((place) => place.exportVerify) && at - standing.verifiedAt > EXPORT_VERIFICATION_MS) {
      return { need: "verification", message: "Exporting protected content asks you to verify again with your security key or your device's lock." };
    }
    return undefined;
  }

  async function record(context: ExecutionContext, resource: ResourceRef, use: ContentUse, outcome: "done" | "forbidden", reason?: string) {
    if (!options.audit) return;
    await options.audit.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel,
      capability: outcome === "done" ? PROTECTED_OPENED : PROTECTED_REFUSED, outcome, requestId: context.requestId,
      ...(context.delegation ? { delegation: context.delegation } : {}), ...(context.taskId ? { taskId: context.taskId } : {}),
      operation: {
        service: "authorization", resource,
        browser: { use, ...(context.browser ? { key: context.browser.key, hardware: context.browser.hardware } : {}), ...(reason ? { reason } : {}) },
      },
    }).catch(() => undefined);
  }

  async function protect(context: ExecutionContext, resource: ResourceRef, use: ContentUse) {
    const places = await protectedPlaces(context.workspace, resource, context);
    if (!places.length) return;
    const missing = await lack(context, places, use);
    // An open connection is asked every few seconds; only its first opening and what is refused go to the audit.
    if (!missing) {
      if (use !== "collaborate") await record(context, resource, use, "done");
      return;
    }
    await record(context, resource, use, "forbidden", missing.message);
    const detail: ProtectedRefusal = { protected: true, places: places.map(({ type, id }) => ({ type, id })), need: missing.need };
    throw new WorkspaceError("forbidden", missing.message, {
      detail: detail as unknown as Record<string, never>,
      hint: missing.need === "browser" ? "Open it on the workspace's page in a browser an approver approved." : "Open it on the workspace's page in this browser to ask for approval or verify again.",
    });
  }

  /* ---- who manages and approves ---- */

  /** Whether the caller manages the Team Drive a place is in, or is. */
  async function managesDriveOf(context: ExecutionContext, place: { type: string; id: string }) {
    const placement = await placementOf(context.workspace, place, context).catch(() => undefined);
    return Boolean(placement?.boundary && placement.boundary.role === "manager" && !placement.boundary.hidden);
  }
  async function mayManage(context: ExecutionContext, place: { type: string; id: string }) {
    if (administers(context.role) && context.actor.kind === "person") return true;
    return context.actor.kind === "person" && !context.actor.agent && managesDriveOf(context, place);
  }
  /** The protected places the caller manages. */
  async function managed(context: ExecutionContext) {
    const all = await repository.protections(context.workspace);
    if (administers(context.role)) return all;
    const mine: ProtectionRow[] = [];
    for (const place of all) if (await mayManage(context, place)) mine.push(place);
    return mine;
  }
  /** The protected places the caller approves browsers for. */
  async function approvedBy(context: ExecutionContext) {
    const all = await repository.protections(context.workspace);
    if (administers(context.role)) return all;
    const mine: ProtectionRow[] = [];
    for (const place of all) if (place.approvers === "managers" && await mayManage(context, place)) mine.push(place);
    return mine;
  }
  const notYours = () => new WorkspaceError("forbidden", "Only the organization's administrators, and a Team Drive's managers within their Drive, manage its protection.");

  const scoped = (view: BrowserView | undefined, scope: Set<string>): BrowserView => {
    if (!view) throw new WorkspaceError("not_found", "There is no such browser waiting or approved.");
    return { ...view, approvals: view.approvals.filter((entry) => scope.has(placeKey(entry.place))) };
  };
  function pick(scope: ProtectionRow[], asked?: PlaceRef[]) {
    const keys = new Set(scope.map(placeKey));
    if (!asked) return scope;
    for (const place of asked) if (!keys.has(placeKey(place))) throw new WorkspaceError("forbidden", "You do not approve browsers for that place.");
    return scope.filter((place) => asked.some((entry) => placeKey(entry) === placeKey(place)));
  }
  const browsers = () => {
    if (!options.browsers) throw new WorkspaceError("not_configured", "Approving browsers needs accounts: this workspace has none.");
    return options.browsers;
  };

  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => Promise<unknown>): Capability =>
    ({ definition, run: run as Capability["run"] });
  const capabilities: Capability[] = [
    capability(protectionCapabilities.list, async (_input, context) => ({ places: await managed(context) })),
    capability<{ resource: PlaceRef } & Partial<ProtectionSetting>>(protectionCapabilities.set, async (input, context) => {
      const { resource } = input;
      if (!resolvers.has(resource.type)) throw new WorkspaceError("unsupported", `Nothing here protects ${resource.type}.`);
      if (!options.browsers) throw new WorkspaceError("not_configured", "Protection needs accounts: without them no browser can be approved.");
      if (!await placementOf(context.workspace, resource)) throw new WorkspaceError("not_found", "There is no such Team Drive, folder or file.");
      if (!await mayManage(context, resource)) throw notYours();
      const before = (await repository.protections(context.workspace, resource.type, [resource.id]))[0];
      const place: ProtectionRow = {
        type: resource.type, id: resource.id,
        approvers: input.approvers ?? before?.approvers ?? DEFAULT_PROTECTION.approvers,
        reverifyHours: input.reverifyHours ?? before?.reverifyHours ?? DEFAULT_PROTECTION.reverifyHours,
        exportVerify: input.exportVerify ?? before?.exportVerify ?? DEFAULT_PROTECTION.exportVerify,
        approvalDays: input.approvalDays ?? before?.approvalDays ?? DEFAULT_PROTECTION.approvalDays,
        by: context.actor.id, at: now(),
      };
      await repository.atomically(async (store) => {
        await store.putProtection(context.workspace, place);
        await options.events?.publish(context, protectionEvent.type, { type: resource.type, resource: resource.id, protected: true }, { subject: resource.id });
      });
      return place;
    }),
    capability<{ resource: PlaceRef }>(protectionCapabilities.remove, async ({ resource }, context) => {
      if (!await mayManage(context, resource)) throw notYours();
      const removed = await repository.atomically(async (store) => {
        const done = await store.removeProtection(context.workspace, resource.type, resource.id);
        if (done) await options.events?.publish(context, protectionEvent.type, { type: resource.type, resource: resource.id, protected: false }, { subject: resource.id });
        return done;
      });
      if (removed) await options.browsers?.forget(context.workspace, resource);
      return { removed };
    }),
    capability<{ state?: "pending" | "approved" }>(protectionCapabilities.approvals, async ({ state }, context) => {
      const scope = await approvedBy(context);
      if (!scope.length || !options.browsers) return { browsers: [] };
      return { browsers: await options.browsers.list(context.workspace, new Set(scope.map(placeKey)), state) };
    }),
    capability<{ key: string; user: string; places?: PlaceRef[] }>(protectionCapabilities.approve, async ({ key, user, places }, context) => {
      const scope = await approvedBy(context);
      const chosen = pick(scope, places);
      const lifetime = new Map(chosen.map((place) => [placeKey(place), place.approvalDays * DAY]));
      const at = now();
      const view = await browsers().decide(context, user, key, chosen, "approved", (place) => at + (lifetime.get(placeKey(place)) ?? DEFAULT_PROTECTION.approvalDays * DAY));
      return scoped(view, new Set(scope.map(placeKey)));
    }),
    capability<{ key: string; user: string; places?: PlaceRef[] }>(protectionCapabilities.decline, async ({ key, user, places }, context) => {
      const scope = await approvedBy(context);
      const view = await browsers().decide(context, user, key, pick(scope, places), "declined");
      return scoped(view, new Set(scope.map(placeKey)));
    }),
    capability<{ key: string; user: string }>(protectionCapabilities.revoke, async ({ key, user }, context) => {
      const scope = await approvedBy(context);
      // An administrator ends the browser; a Team Drive's manager only its approvals for their Drives (EAT-12).
      const whole = administers(context.role);
      if (!whole && !scope.length) throw new WorkspaceError("forbidden", "You do not approve browsers for any protected place.");
      const view = await browsers().revoke(context, user, key, whole ? undefined : scope);
      await options.audit?.add({
        id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: "authorization.browser.revoked", outcome: "done",
        requestId: context.requestId, operation: { service: "authorization", resource: { workspace: context.workspace, type: "identity.browser", id: key }, onBehalfOf: user,
          browser: { key, reason: whole ? "revoked by an administrator" : "approvals for a Team Drive revoked by its manager" } },
      }).catch(() => undefined);
      return scoped(view, new Set(scope.map(placeKey)));
    }),
  ];

  /**
   * Why someone can or cannot reach a file's content, as protection and approved browsers decide it (ENT-045): each
   * protected place above it with its setting, and the person's browsers approved for all of them, or why none is.
   * Told to Admin's "why can or cannot" through ACCESS_REASONS; a refusal here closes the content, not the sharing.
   */
  async function reasons(workspace: string, user: string, resource: { type: string; id: string }): Promise<AccessReason[]> {
    const places = await protectedPlaces(workspace, resource);
    if (!places.length) return [];
    const at = now();
    const date = (value: number) => new Date(value).toISOString().slice(0, 16).replace("T", " ") + " UTC";
    const told: AccessReason[] = places.map((place) => ({
      kind: "protection", where: placeKey(place), at: place.at, by: place.by,
      message: `Protected on ${place.id === resource.id ? "the file itself" : `${place.type} ${place.id}`}: its content opens only in a browser approved for it by ${place.approvers === "managers" ? "the organization's administrators or the shared drive's managers" : "the organization's administrators"}, for ${place.approvalDays} days at a time; a key kept in the browser verifies again every ${place.reverifyHours} hours${place.exportVerify ? ", and exporting asks to verify again each time" : ""}. Programs, agents, Copilot, the index and covers are refused it.`,
    }));
    const views = (await options.browsers?.list(workspace, new Set(places.map(placeKey))).catch(() => [] as BrowserView[]) ?? []).filter((view) => view.user === user);
    const standing = (view: BrowserView) => places.map((place) => view.approvals.find((entry) => entry.place.type === place.type && entry.place.id === place.id
      && entry.state === "approved" && (entry.expiresAt ?? 0) > at));
    let approved = 0;
    for (const view of views) {
      const which = `${view.name} on ${view.system}`;
      if (view.revokedAt !== undefined) {
        told.push({ kind: "browser", at: view.revokedAt, message: `${which} was revoked: it opens nothing protected.` });
        continue;
      }
      const approvals = standing(view);
      if (approvals.every(Boolean)) {
        approved++;
        const until = Math.min(...approvals.map((entry) => entry!.expiresAt ?? at));
        const stale = !view.hardware && at - view.verifiedAt > Math.min(...places.map((place) => place.reverifyHours)) * HOUR;
        told.push({
          kind: "browser", allows: true, at: view.verifiedAt,
          message: `${which}, approved until ${date(until)}, its key ${view.hardware ? "bound to the device's hardware" : "kept in the browser"}${stale ? "; it must verify again with a security key or the device's lock before it opens anything" : ""}.`,
        });
      } else if (view.approvals.some((entry) => entry.state === "pending")) {
        told.push({ kind: "browser", at: view.createdAt, message: `${which} waits for an approver to approve it.` });
      } else {
        told.push({ kind: "browser", message: `${which} is not approved for every protected place above the file: its approval was declined, revoked or ran out.` });
      }
    }
    if (!approved) {
      told.push({ kind: "browser", allows: false, message: "No browser of theirs is approved for it, so its content opens for them nowhere until an approver approves one. They ask by opening the file in the browser they use." });
    }
    return told;
  }

  /** The authorization service with protection added: `register` also keeps the resolvers protection needs. */
  function extend(base: Authorization): Authorization {
    return {
      ...base,
      register(resolver) {
        resolvers.set(resolver.type, resolver);
        base.register(resolver);
      },
      async explain(context, resource) {
        const explanation = await base.explain(context, resource);
        const places = await protectedPlaces(context.workspace, resource, context);
        if (!places.length) return explanation;
        const missing = await lack(context, places, "open");
        return { ...explanation, protection: { places: places.map(({ type, id }) => ({ type, id })), allowed: !missing, ...(missing ? { reason: missing.message } : {}) } };
      },
      protect,
      protectedPlaces: (workspace, resource) => protectedPlaces(workspace, resource),
      protectedAmong,
    };
  }

  return { extend, capabilities, protectedPlaces, protect, reasons };
}
