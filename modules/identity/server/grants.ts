import { randomUUID } from "node:crypto";
import { administrationLeftOut } from "@open-workspace/core/capability";
import { approvedGrantItem, grantDurations, grantItemSchema, type AuthorizationDetail, type GrantDuration } from "@open-workspace/core/grant";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import type { ConfigReader } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { AppGrant, AppsRepository } from "./apps-repository.ts";

type Offer = NonNullable<ConsentRequestView["items"]>[number];
const bounded = grantDurations.filter(duration => duration !== "until_revoked");
function appRule(value: string) {
  const [app, preferred, maximum, unlimited, ...rest] = value.trim().split(/\s+/);
  if (!app || !grantDurations.includes(preferred as GrantDuration) || !bounded.some(value => value === maximum)
    || !["true", "false"].includes(unlimited) || rest.length || (preferred === "until_revoked" ? unlimited !== "true"
      : grantDurations.indexOf(preferred as GrantDuration) > grantDurations.indexOf(maximum as GrantDuration))) {
    throw new WorkspaceError("invalid_input", "Use an app id, a default duration, a bounded maximum and true or false for until revoked.");
  }
  return { app, preferred: preferred as GrantDuration, maximum: maximum as GrantDuration, unlimited: unlimited === "true" };
}
const setting = { scopes: ["organization"], version: 1, effect: "live" } satisfies Partial<ServerConfigDefinition>;
export const grantSettings: ServerConfigDefinition[] = [
  { ...setting, key: "identity.grantDefault", type: "enum", options: [...grantDurations], default: "P30D", label: "Default grant duration", description: "Initial choice for a resource grant." },
  { ...setting, key: "identity.grantMaximum", type: "enum", options: bounded, default: "P90D", label: "Longest timed grant", description: "Longest bounded duration a person may select." },
  { ...setting, key: "identity.grantUntilRevoked", type: "boolean", default: false, label: "Allow grants until revoked", description: "Offer grants without a time limit." },
  { ...setting, key: "identity.grantAppRules", type: "list", default: [], label: "Grant durations by app",
    description: "For each app specify its id, default duration, bounded maximum and whether to allow until revoked.",
    normalize(value) {
      const entries = (value as string[]).map(appRule);
      if (new Set(entries.map(entry => entry.app)).size !== entries.length) throw new WorkspaceError("invalid_input", "Use one rule per app.");
      return value;
    } },
];

export async function grantOffers(reader: ConfigReader | undefined, workspace: string, app: string, details: AuthorizationDetail[]): Promise<Offer[]> {
  const read = async (key: string) => (await reader?.resolve(key, { organization: workspace }))?.value;
  const rules = (await read("identity.grantAppRules") ?? []) as string[];
  const rule = rules.map(appRule).find(entry => entry.app === app);
  const maximum = rule?.maximum ?? (await read("identity.grantMaximum") ?? "P90D") as GrantDuration;
  const unlimited = rule?.unlimited ?? (await read("identity.grantUntilRevoked") ?? false);
  const preferred = rule?.preferred ?? (await read("identity.grantDefault") ?? "P30D") as GrantDuration;
  return details.map(detail => {
    const choices = grantDurations.filter((duration, i) => (duration === "until_revoked" ? unlimited : i <= grantDurations.indexOf(maximum))
      && (!detail.duration || i <= grantDurations.indexOf(detail.duration)));
    const initial = detail.duration ?? preferred;
    return { detail, confirm: false, choices, duration: choices.includes(initial) ? initial : choices[choices.length - 1] };
  });
}

export function approvedItems(offers: Offer[], selected: unknown) {
  if (!Array.isArray(selected)) throw new WorkspaceError("invalid_input", "Select the items to approve.");
  const seen = new Set<number>();
  return selected.map(entry => {
    const index = entry?.index;
    if (!Number.isInteger(index) || !offers[index] || seen.has(index)) throw new WorkspaceError("invalid_input", "Select each requested item at most once.");
    seen.add(index);
    const { detail, choices } = offers[index];
    if (!choices.includes(entry.duration)) throw new WorkspaceError("forbidden", `Allowed durations for ${detail.actions.join(", ")}: ${choices.join(", ")}.`);
    return { detail, duration: entry.duration as GrantDuration };
  });
}

const id = { type: "string", minLength: 1 };
function event(type: string, description: string): EventDefinition {
  return { type, description, resource: "identity.grant.item", version: 1, data: { type: "object", additionalProperties: false,
    required: ["grant", "item"], properties: { grant: id, item: id } } };
}
export const grantCreated = event("identity.grant.item.created", "A person approved resource-bound actions for a registered application.");
export const grantRevoked = event("identity.grant.item.revoked", "A resource-bound grant item was revoked for an application.");
export async function recordGrants(store: AppsRepository, events: Events | undefined, context: ExecutionContext, grant: string,
  items: ReturnType<typeof approvedItems>, now: number) {
  const recorded: string[] = [];
  for (const { detail, duration } of items) {
    const item = approvedGrantItem(detail, duration, { id: randomUUID(), grant, grantedBy: context.actor.id }, () => now);
    await store.putGrantItem(item, duration === "once");
    await events?.publish(context, grantCreated.type, { grant, item: item.id }, { subject: item.id });
    recorded.push(item.id);
  }
  return recorded;
}

export const grantNarrowed = event("identity.grant.item.narrowed", "A person narrowed the actions, duration or confirmation of a grant item.");

/** Called inside the grant transaction so subscribers see exactly the items this revocation ended. */
export async function revokeAppGrant(store: AppsRepository, events: Events | undefined, grant: AppGrant, now: number, context: ExecutionContext) {
  const items = await store.grantItems(grant.id);
  await store.revokeGrant(grant.id, now);
  for (const item of items) if (item.revokedAt === undefined) {
    await events?.publish({ ...context, workspace: grant.workspace }, grantRevoked.type, { grant: grant.id, item: item.id }, { subject: item.id });
  }
}

export function grantCapabilities(repository: AppsRepository, events?: Events): Capability[] {
  const common = { version: 1, module: "identity", channels: ["http", "cli", "mcp"], execution: "inline", openWorld: false, idempotent: true,
    leftOut: { automation: "Only an authenticated person may manage items in their own grant." } } as const;
  const list = { type: "array", items: grantItemSchema };
  const who = (context: ExecutionContext) => {
    if (context.delegation || context.actor.kind !== "person" || context.actor.agent) throw new WorkspaceError("forbidden", "A person must manage their own grant items.");
    return context.actor.id;
  };
  const read = { ...common, kind: "query", effect: "none", requires: { scopes: ["read"] } } as const;
  const change = { ...common, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
  return [
    { definition: { ...read, id: "identity.app.grant.list", acts: [{ act: "read", resource: "identity.grant.item" }],
      description: "List the caller's resource grant items in the active organization, optionally filtered by application id. Each item names its parent grant.",
      input: { type: "object", properties: { app: id }, additionalProperties: false }, output: list },
      run: ({ app }, context) => repository.grantItemsOf(who(context), context.workspace, app as string | undefined) },
    { definition: { ...read, id: "identity.grant.item.list", administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
    acts: [{ act: "read", resource: "identity.grant.item" }],
      description: "List resource items of a specified parent grant for an administrator in the active organization, including their expiration and revocation times.",
      input: { type: "object", required: ["grant"], properties: { grant: id }, additionalProperties: false }, output: list },
      authorizeCaller(context) {
        if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "An administrator is required.", { detail: { resolution: "ask_admin" } });
      },
      run: async ({ grant }, context) => {
        const parent = await repository.grant(String(grant));
        if (parent?.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such grant in this organization.");
        return repository.grantItems(parent.id);
      } },
    { definition: { ...change, id: "identity.app.grant.revoke", acts: [{ act: "revoke", resource: "identity.grant.item" }],
      description: "Revoke one resource grant item for the caller in the active organization. Returns whether the item changed. Other items and tokens remain valid.",
      input: { type: "object", required: ["id"], properties: { id }, additionalProperties: false },
      output: { type: "object", required: ["revoked"], properties: { revoked: { type: "boolean" } } } },
      run: ({ id }, context) => repository.atomically(async store => {
        const item = (await store.grantItemsOf(who(context), context.workspace)).find(item => item.id === id);
        if (!item || !await store.revokeGrantItem(item.id, Date.now())) return { revoked: false };
        await events?.publish(context, grantRevoked.type, { grant: item.grant, item: item.id }, { subject: item.id });
        return { revoked: true };
      }) },
    { definition: { ...change, id: "identity.app.grant.narrow", acts: [{ act: "narrow", resource: "identity.grant.item" }],
      description: "Narrow one of the caller's standing items by dropping actions, shortening its end or requiring confirmation. Returns the resulting item.",
      input: { type: "object", additionalProperties: false, required: ["id"], properties: {
        id, expiresAt: { type: "integer", minimum: 0 }, confirm: { type: "boolean" },
        acts: { type: "array", minItems: 1, uniqueItems: true, items: id },
      } }, output: grantItemSchema },
      run: (input, context) => repository.atomically(async store => {
        const item = (await store.grantItemsOf(who(context), context.workspace)).find(item => item.id === input.id);
        if (!item) throw new WorkspaceError("not_found", "There is no such grant item.");
        const acts = (input.acts as string[] | undefined) ?? item.acts;
        const confirm = (input.confirm as boolean | undefined) ?? item.confirm;
        const expiresAt = (input.expiresAt as number | undefined) ?? item.expiresAt;
        if (item.revokedAt !== undefined || acts.some(act => !item.acts.includes(act)) || (item.confirm && !confirm)
          || (item.expiresAt !== undefined && expiresAt! > item.expiresAt)) throw new WorkspaceError("forbidden", "A grant item can only be narrowed.");
        if (item.acts.length === acts.length && expiresAt === item.expiresAt && confirm === item.confirm) return item;
        await store.narrowGrantItem(item.id, acts, expiresAt, confirm);
        await events?.publish(context, grantNarrowed.type, { grant: item.grant, item: item.id }, { subject: item.id });
        return { ...item, acts, confirm, ...(expiresAt === undefined ? {} : { expiresAt }) };
      }) },
  ];
}
