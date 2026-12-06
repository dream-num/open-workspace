import { token } from "./module.ts";

/*
 * Trusted partner domains port (BP18; ADP-040): modules that share files, invite guests or send messages outside the
 * organization ask this port before acting, without importing the organization module directly.
 */

export type TrustedDomainAction = "share" | "invite" | "message";

export interface TrustedDomains {
  /**
   * Refuses if the organization limits external collaboration to trusted partner domains and `address` is neither
   * an active non-guest member's address, at one of the organization's verified domains, nor on the trusted partner
   * domains allowlist. Fails closed if the policy or list cannot be read.
   */
  checkAddress(workspace: string, address: string, action: TrustedDomainAction): Promise<void>;
  /** Checks every address in `addresses`, refusing at the first address outside the organization's allowed domains. */
  checkAddresses(workspace: string, addresses: readonly string[], action: TrustedDomainAction): Promise<void>;
  /**
   * Refuses if the organization limits external collaboration to trusted partner domains (or `options.requireTrusted`
   * is true, as when Chat sets `chat.externalMessaging` or `chat.externalSpaces` to `trusted_domains`) and `userId` is
   * a guest whose email domain is not allowed (or who has no email address). Active non-guest members and service
   * accounts pass.
   */
  checkUser(workspace: string, userId: string, action: TrustedDomainAction, options?: { requireTrusted?: boolean }): Promise<void>;
  /** Returns the organization's verified domain names (lowercase), or empty when none are verified. */
  verifiedDomains?(workspace: string): Promise<string[]>;
}

/** The organization module provides it. */
export const TRUSTED_DOMAINS = token<TrustedDomains>(
  "workspace.trusted-domains",
  "checks whether an outside address or guest belongs to a domain the organization trusts",
  "on-use",
);
