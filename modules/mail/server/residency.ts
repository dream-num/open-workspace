import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isSelfHostedProvider, type MailConnectKind, type MailProviderKind, type MailResidency } from "@open-workspace/mail-contracts";
import type { ProviderPlacement, RegionPolicyService } from "@open-workspace/server-core/region";
import type { MailSettings } from "./settings.ts";

/*
 * Where each provider keeps an organization's mail, against its residency policy (G7; GLB-054, GLB-056; G9).
 *
 * The organization's own native mail server keeps mail on its own server, in the organization's region. Gmail, Microsoft 365 and
 * an IMAP server keep it at an outside service, in the region the organization's administrators declared for it
 * (`mail.google.region`, `mail.microsoft.region`, `mail.imap.region`), since only they know where their tenant is;
 * a cloud vendor's own name of a region is never taken as one of the deployment's. A provider whose region nobody
 * declared does not count as meeting a policy that limits storing, as for calls' media (RTC-050). The policy is asked
 * where the caller sees the provider (the menu of mailboxes, the choices to connect one), and checked, with the
 * refusal written to the audit log, before a mailbox is connected there and before mail is sent through it, which
 * keeps a copy at the provider.
 */

const names: Record<MailConnectKind, string> = { gmail: "Gmail", microsoft: "Microsoft 365", imap: "the IMAP servers" };
const undeclared = (kind: MailConnectKind) =>
  `Where ${names[kind]} keeps the organization's mail is not declared, and your organization limits where its data may be kept. An administrator declares its region in Admin › Apps › Mail.`;
const isOutside = (kind: MailProviderKind): kind is MailConnectKind => !isSelfHostedProvider(kind);

export interface MailRegions {
  /** The region a provider keeps the organization's mail in, and whether the policy allows it. Records nothing. */
  of(context: ExecutionContext, kind: MailProviderKind): Promise<{ region?: string; residency?: MailResidency }>;
  /** Refuses, and records the refusal, when the policy does not let mail be kept at the provider. */
  check(context: ExecutionContext, kind: MailProviderKind): Promise<void>;
  /** The outside providers as places the organization's mail is kept, for the region module's view of providers. */
  placements(workspace: string): Promise<ProviderPlacement[]>;
}

export function mailRegions(settings: MailSettings, region: RegionPolicyService | undefined): MailRegions {
  const target = (kind: MailConnectKind, where: string | undefined) => ({ service: `mail.${kind}`, ...(where ? { region: where } : {}) });
  return {
    async of(context, kind) {
      if (!isOutside(kind)) return region ? { region: await region.regionOf(context.workspace), residency: { allowed: true } } : {};
      const where = await settings.region(context.workspace, kind);
      if (!region) return where ? { region: where } : {};
      const decision = await region.decide(context, "store", target(kind, where));
      // Undeclared, it is not this deployment, whatever the check says of a place it cannot name.
      if (!where) return { residency: decision.limited ? { allowed: false, reason: undeclared(kind) } : decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason ?? undeclared(kind) } };
      return { region: where, residency: decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason ?? `Your organization does not allow its mail to be kept in ${where}.` } };
    },
    async check(context, kind) {
      if (!region || !isOutside(kind)) return;
      const where = await settings.region(context.workspace, kind);
      if (!where) {
        const decision = await region.decide(context, "store", target(kind, undefined));
        // As for calls' media, an undeclared place is refused by the decision alone: there is no region to record.
        if (decision.limited || !decision.allowed) throw new WorkspaceError("forbidden", undeclared(kind), { hint: "An administrator sets the provider's region, mail.<provider>.region, in Admin › Apps › Mail." });
        return;
      }
      await region.check(context, "store", target(kind, where));
    },
    async placements(workspace) {
      const offered = await settings.providers(workspace);
      return Promise.all(offered.map(async (kind) => {
        const where = await settings.region(workspace, kind);
        return { id: `mail.${kind}`, name: names[kind] === "the IMAP servers" ? "IMAP servers" : names[kind], kind: "mail", ...(where ? { region: where } : {}), stores: true, processes: false };
      }));
    },
  };
}
