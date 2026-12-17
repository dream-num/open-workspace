import { WorkspaceError } from "@open-workspace/core/errors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigurationService, ConfigContext } from "@open-workspace/server-core/config/service";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Events } from "@open-workspace/server-core/events";
import {
  isSelfHostedProvider, type GroupMailIdentity, type MailPolicyQuery, type MailPolicyUpdate,
  type MailPolicyValues, type MailPolicyView, type ExternalMailMode,
} from "@open-workspace/mail-contracts";
import type { MailGroupRoute, MailRepository } from "./repository.ts";

const fields = ["inbound", "domains", "outbound"] as const;
const keys = fields.map(field => "mail.external." + field);
const conflict = () => new WorkspaceError("conflict", "Mail policy changed. Reload before saving.");
const invalid = (reason: string) => new WorkspaceError("invalid_input", reason);
const forbidden = () => new WorkspaceError("forbidden", "The mail policy does not allow this action.");
type Directory = Pick<Memberships, "mailGroup" | "listMembersForReview" | "listGroupsForReview" | "listDepartments" | "groupAllowsSelfJoin" | "domainOwner">;
type Options = {
  repository: MailRepository;
  configuration?: ConfigurationService;
  memberships?: Directory;
  events?: Events;
  administrator(context: ExecutionContext, action: string): void;
  domains(workspace: string): Promise<string[]>;
  testing(workspace: string): Promise<boolean>;
};

export function normalizedId(id?: string) {
  return id?.trim().replace(/^<|>$/g, "") ?? "";
}

export function mailPolicy({ configuration, repository, memberships, administrator, events, domains, testing }: Options) {
  async function values(workspace: string, user?: string, route?: MailGroupRoute): Promise<Required<MailPolicyValues>> {
    const at = { organization: workspace, user };
    const config = configuration?.definition(keys[0]) ? await configuration.snapshot(at, keys) : undefined;
    const [inbound, allowed, outbound] = await Promise.all(keys.map(key => config?.resolve(key, at)));
    return {
      inbound: route?.inbound ?? (inbound?.value as ExternalMailMode ?? "all"),
      domains: route?.domains ?? (allowed?.value as string[] ?? []),
      outbound: route?.outbound ?? (outbound?.value as boolean ?? true),
    };
  }

  async function targets(workspace: string) {
    const [people, groups, departments] = await Promise.all([
      memberships?.listMembersForReview?.(workspace), memberships?.listGroupsForReview?.(workspace), memberships?.listDepartments?.(workspace),
    ]);
    const result: NonNullable<MailPolicyView["targets"]> = [];
    for (const d of departments ?? []) result.push({ scope: "department", id: d.id, name: d.displayPath });
    for (const g of groups ?? []) {
      if (!g.policyOnly && g.email) result.push({ scope: "address", id: g.id, name: g.name + " · " + g.email });
      if (g.kind !== "department") result.push({ scope: "group", id: g.id, name: g.name });
    }
    for (const p of people ?? []) if (p.state === "active" && p.role !== "guest") {
      result.push({ scope: "user", id: p.userId, name: p.email ? p.name + " · " + p.email : p.name });
    }
    return result;
  }

  async function checkAddress(workspace: string, address: string) {
    const domain = address.split("@")[1];
    if (!domain || !/^[^@\s<>]+@[^@\s<>]+$/.test(address)) throw invalid("Invalid group email address.");
    const owner = await memberships?.domainOwner?.(domain);
    if (!(owner?.verified && owner.workspace === workspace) && !(domain === "openworkspace.test" && await testing(workspace))) {
      throw invalid("Use a verified organization domain for the group address.");
    }
    if (!(await domains(workspace)).includes(domain)) throw invalid("This domain is not hosted here.");
    if ((await repository.bindingsByAddress(address)).length || (await repository.sharedMailboxByAddress(address)).length ||
      (await repository.aliasByAddress(address)).length) throw invalid("This address already belongs to a mailbox.");
  }

  async function ownsAddress(workspace: string, address: string) {
    try {
      await checkAddress(workspace, address);
      return true;
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "invalid_input") return false;
      throw error;
    }
  }

  async function sender(workspace: string, user: string, groupId: string) {
    const route = (await repository.groupRoutes(workspace)).find(entry => entry.groupId === groupId);
    if (!route || route.active === false || route.sendAs === "off") throw forbidden();
    const group = await memberships?.mailGroup?.(workspace, groupId, user);
    if (!group || group.email !== route.address || !(group.manager || (route.sendAs === "members" && group.member))) throw forbidden();
    if (!group.manager && await memberships?.groupAllowsSelfJoin?.(workspace, groupId)) throw forbidden();
    await checkAddress(workspace, route.address);
    return route;
  }

  async function identities(workspace: string, user: string) {
    const result: GroupMailIdentity[] = [];
    const routes = await repository.groupRoutes(workspace);
    if (!routes.length) return result;
    const personal = await values(workspace, user);
    for (const route of routes) {
      if (route.active === false || route.sendAs === "off") continue;
      const group = await memberships?.mailGroup?.(workspace, route.groupId, user);
      if (!group || group.email !== route.address || !(group.manager || (route.sendAs === "members" && group.member))) continue;
      if (!group.manager && await memberships?.groupAllowsSelfJoin?.(workspace, route.groupId)) continue;
      if (!await ownsAddress(workspace, route.address)) continue;
      const groupOutbound = (await values(workspace, undefined, route)).outbound;
      result.push({ id: route.groupId, name: group.name, address: route.address, authority: group.manager ? "managers" : "members",
        groupOutbound, outbound: personal.outbound && groupOutbound });
    }
    return result;
  }

  async function inspect(context: ExecutionContext, query: MailPolicyQuery): Promise<MailPolicyView> {
    administrator(context, "review external mail policies");
    const { workspace } = context;
    const { scope, id } = query;
    const choices = await targets(workspace);
    if (scope === "organization" ? Boolean(id) : !choices.some(item => item.scope === scope && item.id === id)) {
      throw invalid("Choose an active mail policy target.");
    }
    if (!configuration) throw new WorkspaceError("not_configured", "Mail settings are unavailable.");
    const at: ConfigContext = { organization: workspace };
    if (scope !== "organization" && scope !== "address") at[scope] = id;
    const reader = await configuration.snapshot(at, keys);
    const fieldsAt = await Promise.all(keys.map(key => reader.resolve(key, at)));
    const route = scope === "address" ? (await repository.groupRoutes(workspace)).find(r => r.groupId === id) : undefined;
    const address = scope === "address" ? (await memberships?.mailGroup?.(workspace, id!))?.email : undefined;
    const local = scope === "address" ? [] : await Promise.all(keys.map(key => reader.stored(key, scope, at)));
    const own: MailPolicyValues = {};
    const effective: MailPolicyValues = {};
    const sources = {} as MailPolicyView["sources"];
    fields.forEach((key, i) => {
      const resolved = fieldsAt[i];
      const selected = scope === "address" ? route?.[key] : local[i]?.value;
      if (selected !== undefined) Object.assign(own, { [key]: selected });
      const override = scope === "address" && selected !== undefined;
      Object.assign(effective, { [key]: override ? selected : resolved.value });
      const ids = resolved.sourceDepartment ? [resolved.sourceDepartment] : resolved.sourceGroups ?? [];
      sources[key] = { layer: override ? "address" : resolved.source, names: ids.map(source =>
        choices.find(choice => (choice.scope === "group" || choice.scope === "department") && choice.id === source)?.name ?? source) };
    });
    return {
      own, effective: effective as Required<MailPolicyValues>, sources, targets: choices,
      version: scope === "address" ? String(route?.version ?? 0) : local.map(entry => entry.version).join("."),
      ...(scope === "address" && { address, options: { active: Boolean(route && route.active !== false && route.address === address), sendAs: route?.sendAs ?? "off", reply: route?.reply ?? "sender",
        ...(route?.replyAddress && { replyAddress: route.replyAddress }) } }),
      ...(scope === "user" && { identities: await identities(workspace, id!) }),
    };
  }

  async function change(context: ExecutionContext, input: MailPolicyUpdate) {
    const { workspace } = context;
    const { id, scope, options } = input;
    const before = await inspect(context, input);
    if (before.version !== input.version) throw conflict();
    const list = input.domains && [...new Set(input.domains.map(domain => domain.trim().toLowerCase()))];
    if (list?.some(domain => !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))) throw invalid("Enter valid sender domains.");
    if (input.inbound === "domains" && !list?.length) throw invalid("Add at least one allowed domain.");
    const own = { inbound: input.inbound, domains: list, outbound: input.outbound };
    if (scope === "address") {
      if (!before.address || !options) throw invalid("Select a group address and its sending permissions.");
      // Pausing an existing route must work even after DNS verification lapses.
      // An inactive route still reserves the address, so a new claim must be checked.
      const current = options.active === false && before.version !== "0" ? await repository.groupRoute(before.address) : undefined;
      if (current?.workspace !== workspace || current.groupId !== id) await checkAddress(workspace, before.address);
      const replyAddress = options.replyAddress?.trim().toLowerCase();
      if (options.reply === "custom" && (!replyAddress || !/^[^@\s<>,;]+@[^@\s<>,;]+$/.test(replyAddress))) throw invalid("Enter a valid reply address.");
      if (options.active !== false && options.sendAs === "members" && await memberships?.groupAllowsSelfJoin?.(workspace, id!)) throw forbidden();
      const version = Number(before.version);
      if (!await repository.putGroupRoute({
        workspace, address: before.address, groupId: id!, version: version + 1, ...own,
        active: options.active !== false, sendAs: options.sendAs, reply: options.reply, ...(options.reply === "custom" && { replyAddress }),
      }, version)) throw conflict();
    } else {
      if (scope === "group" && await memberships?.groupAllowsSelfJoin?.(workspace, id!)) throw forbidden();
      const at: ConfigContext = { organization: workspace };
      if (scope !== "organization") at[scope] = id;
      const versions = input.version.split(".").map(Number);
      const changes = fields.flatMap((field, index) => JSON.stringify(before.own[field]) === JSON.stringify(own[field]) ? [] :
        [{ key: keys[index], value: own[field], expectedVersion: versions[index], actor: context.actor.id }]);
      if (changes.length) await configuration!.changeMany(scope, at, changes, context);
    }
    await events?.publish(context, "mail.routing.policy.changed", { scope, target: id ?? workspace });
    return inspect(context, input);
  }

  async function localMailboxes(workspace: string) {
    const addresses = new Map<string, string>();
    for (const b of await repository.bindings(workspace)) {
      if (isSelfHostedProvider(b.provider) && b.state === "active" && (!b.kind || b.kind === "personal") && !addresses.has(b.user)) {
        addresses.set(b.user, b.address.toLowerCase());
      }
    }
    return addresses;
  }

  async function recipientMap(workspace: string, lists: Map<string, string>) {
    const local = await localMailboxes(workspace);
    const replacements = new Map<string, string>();
    for (const id of lists.values()) {
      const group = await memberships?.mailGroup?.(workspace, id);
      for (const person of group?.recipients ?? []) {
        const address = local.get(person.user);
        if (address) replacements.set(person.email, address);
      }
    }
    return replacements;
  }

  async function replyDestination(workspace: string, lists: Map<string, string>, visible: string[], route?: MailGroupRoute) {
    const recipients = [...lists.keys()].filter(email => visible.includes(email));
    const selected = recipients.length === 1 ? await repository.groupRoute(recipients[0]) : undefined;
    const policy = route ?? (selected?.workspace === workspace && selected.active !== false && selected.groupId === lists.get(selected.address) ? selected : undefined);
    if (policy?.reply === "group") return policy.address;
    if (policy?.reply === "custom") return policy.replyAddress;
    if (policy?.reply !== "managers") return route?.address;
    const group = await memberships?.mailGroup?.(workspace, policy.groupId);
    const mailboxes = await localMailboxes(workspace);
    const local = new Set(await domains(workspace));
    const managers = group?.managers.flatMap(person => mailboxes.get(person.user) ??
      (local.has(person.email.split("@")[1]) ? [person.email] : []));
    const address = [...new Set(managers)].join(", ");
    if (!address) throw invalid("This group has no manager with a local mailbox.");
    return address;
  }

  async function checkOutbound(workspace: string, user: string, recipients: string[], route?: MailGroupRoute) {
    const person = await values(workspace, user);
    if (person.outbound && (!route || (await values(workspace, undefined, route)).outbound)) return;
    const local = new Set(await domains(workspace));
    if (recipients.some(address => !local.has(address.split("@")[1]?.toLowerCase()))) throw forbidden();
  }

  return { inspect, replyDestination, recipientMap, localMailboxes, change, values, identities, sender, checkAddress, ownsAddress, checkOutbound };
}
export type ExternalPolicy = ReturnType<typeof mailPolicy>;
