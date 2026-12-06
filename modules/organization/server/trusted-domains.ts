import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  domainOfAddress, normalizeTrustedDomain, trustedDomainCapabilities, trustedDomainEvents, trustedDomainSettingKeys,
  type TrustedDomain, type TrustedDomainsView,
} from "@open-workspace/core/trusted-domains";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { TrustedDomainAction, TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Trusted partner domains (BP18; ADP-040): keeps an organization's allowlist of external domains and enforces it
 * across external file sharing, guest invitations, and outside messaging when `organization.trustedDomainsOnly` is on.
 * Fails closed when the policy or domain list cannot be read.
 */

export const trustedDomainSettings: ConfigDefinition[] = [{
  key: trustedDomainSettingKeys.only,
  version: 1, type: "boolean",
  label: "Limit external collaboration to trusted domains",
  description: "When on, sharing files with guests, inviting guests and messaging outside the organization are limited to the organization's own verified domains and its trusted partner domains list.",
  default: false, scopes: ["organization"], effect: "live",
}];

const actionPhrase: Record<TrustedDomainAction, string> = {
  share: "external sharing",
  invite: "guest invitations",
  message: "messaging outside the organization",
};

function refuse(action: TrustedDomainAction, domain: string | undefined): never {
  const what = actionPhrase[action];
  throw new WorkspaceError("forbidden", domain
    ? `Your organization limits ${what} to trusted partner domains. ${domain} is not on the trusted domains list.`
    : `Your organization limits ${what} to trusted partner domains, and this account has no verified domain.`);
}

export function createTrustedDomains(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  memberships?: Pick<Memberships, "membersByAddress">;
  events?: Events;
  now?: () => number;
}): { port: TrustedDomains; capabilities: Capability[] } {
  const { repository, configuration, memberships, events } = options;
  const clock = options.now ?? Date.now;

  async function isRestricted(workspace: string): Promise<boolean> {
    if (!configuration) return false;
    try {
      return await configuration.value<boolean>(trustedDomainSettingKeys.only, { organization: workspace }) === true;
    } catch {
      throw new WorkspaceError("unavailable", "The organization's trusted domains policy could not be checked right now. Try again.");
    }
  }

  async function allowedDomains(workspace: string): Promise<Set<string>> {
    try {
      const [own, trusted] = await Promise.all([repository.domains(workspace), repository.trustedDomains(workspace)]);
      const allowed = new Set<string>();
      for (const entry of own) if (entry.verifiedAt !== undefined) allowed.add(entry.domain.toLowerCase());
      for (const entry of trusted) allowed.add(entry.domain.toLowerCase());
      return allowed;
    } catch {
      throw new WorkspaceError("unavailable", "The organization's trusted domains list could not be read right now. Try again.");
    }
  }

  const port: TrustedDomains = {
    async verifiedDomains(workspace) {
      const own = await repository.domains(workspace);
      return own.filter((entry) => entry.verifiedAt !== undefined).map((entry) => entry.domain.toLowerCase());
    },
    async checkAddress(workspace, address, action) {
      await port.checkAddresses(workspace, [address], action);
    },
    async checkAddresses(workspace, addresses, action) {
      if (!addresses.length || !await isRestricted(workspace)) return;
      const allowed = await allowedDomains(workspace);
      const normalized = addresses.map((entry) => entry.trim().toLowerCase());
      const internal = action === "message" && memberships?.membersByAddress
        ? await memberships.membersByAddress(workspace, normalized).catch(() => {
            throw new WorkspaceError("unavailable", "Organization members could not be checked against trusted domains right now. Try again.");
          })
        : undefined;
      for (const address of normalized) {
        const domain = domainOfAddress(address);
        if (!domain) refuse(action, undefined);
        if (allowed.has(domain)) continue;
        if (action === "message") {
          const role = internal?.get(address);
          if (role && role !== "guest") continue;
        }
        refuse(action, domain);
      }
    },
    async checkUser(workspace, userId, action, options) {
      if (!options?.requireTrusted && !await isRestricted(workspace)) return;
      let member;
      try {
        member = await repository.member(workspace, userId);
      } catch {
        throw new WorkspaceError("unavailable", "Membership could not be checked against trusted domains right now. Try again.");
      }
      // Service accounts and non-guest members are internal to the organization.
      if (!member || member.role !== "guest") return;
      const domain = domainOfAddress(member.email);
      if (!domain) refuse(action, undefined);
      const allowed = await allowedDomains(workspace);
      if (!allowed.has(domain)) refuse(action, domain);
    },
  };

  const checkAdmin = (context: { role?: "owner" | "admin" | "member" | "guest"; scopes: readonly string[] }) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", "Only the organization's owners and administrators can manage trusted partner domains.");
    }
  };

  const capabilities: Capability[] = [
    {
      definition: trustedDomainCapabilities.list,
      async run(_input, context): Promise<TrustedDomainsView> {
        checkAdmin(context);
        const [only, domains] = await Promise.all([isRestricted(context.workspace), repository.trustedDomains(context.workspace)]);
        return { only, domains };
      },
    },
    {
      definition: trustedDomainCapabilities.add,
      async run(input, context): Promise<TrustedDomain> {
        checkAdmin(context);
        const { domain, note } = input as { domain: string; note?: string };
        const normalized = normalizeTrustedDomain(domain);
        if (!normalized) throw new WorkspaceError("invalid_input", "That is not a valid external domain name, such as partner.example.");
        const cleanedNote = typeof note === "string" && note.trim() ? note.trim().slice(0, 200) : undefined;
        const entry: TrustedDomain = { domain: normalized, ...(cleanedNote ? { note: cleanedNote } : {}), addedBy: context.actor.id, addedAt: clock() };
        await repository.putTrustedDomain(context.workspace, entry);
        await events?.publish(context, trustedDomainEvents.changed.type, {
          domain: normalized, action: "added", ...(cleanedNote ? { note: cleanedNote } : {}),
        }, { subject: normalized });
        return entry;
      },
    },
    {
      definition: trustedDomainCapabilities.remove,
      async run(input, context): Promise<{ removed: string }> {
        checkAdmin(context);
        const { domain } = input as { domain: string };
        const normalized = normalizeTrustedDomain(domain);
        if (!normalized) throw new WorkspaceError("invalid_input", "That is not a valid domain name.");
        const removed = await repository.removeTrustedDomain(context.workspace, normalized);
        if (!removed) throw new WorkspaceError("not_found", "This organization does not list that trusted domain.");
        await events?.publish(context, trustedDomainEvents.changed.type, { domain: normalized, action: "removed" }, { subject: normalized });
        return { removed: normalized };
      },
    },
  ];

  return { port, capabilities };
}
