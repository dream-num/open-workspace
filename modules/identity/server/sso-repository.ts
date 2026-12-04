import type { SsoProtocol } from "@open-workspace/core/sso";

/*
 * Storage contract for organization-level external single sign-on providers (OIDC and SAML 2.0 SP) and single-use
 * SAML assertion replay protection (BP18, ADP-060; migration 348).
 *
 * OIDC client secrets are kept only as references into the sealed secret store (`clientSecretRef`), never raw text.
 */

export interface StoredSsoProvider {
  id: string;
  workspace: string;
  protocol: SsoProtocol;
  name: string;
  enabled: boolean;
  domains: string[];
  issuer?: string;
  clientId?: string;
  /** Reference into `SECRETS` (`secret:<uuid>`), never the plaintext secret. */
  clientSecretRef?: string;
  scopes?: string[];
  idpEntityId?: string;
  ssoUrl?: string;
  /** Public X.509 signing certificate in PEM format (SAML only). */
  certificatePem?: string;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface SsoProvidersRepository {
  /** Lists all configured SSO providers for one organization, ordered by creation time. */
  list(workspace: string): Promise<StoredSsoProvider[]>;
  /** Finds one provider by its globally unique id. */
  get(id: string): Promise<StoredSsoProvider | undefined>;
  /** Finds SSO providers serving the given normalized lowercase email domain (enabled only unless `includeDisabled` is true). */
  byDomain(domain: string, includeDisabled?: boolean): Promise<StoredSsoProvider[]>;
  /** Inserts a new SSO provider row. */
  create(entry: StoredSsoProvider): Promise<void>;
  /** Updates a provider row only when its stored version matches `expectedVersion`, incrementing version by 1. */
  update(entry: StoredSsoProvider, expectedVersion: number): Promise<boolean>;
  /** Deletes a provider belonging to `workspace`. Answers whether a row was removed. */
  remove(workspace: string, id: string): Promise<boolean>;
  /**
   * Atomically claims a SAML Assertion ID for single-use replay protection until `expiresAt`.
   * Returns true if claimed now, false if already seen and not yet expired.
   */
  claimAssertion(providerId: string, assertionId: string, expiresAt: number, now: number): Promise<boolean>;
  /** Sweeps expired SAML assertion replay entries. */
  sweepAssertions(now: number): Promise<void>;
  /** Runs a group of reads and writes atomically in a single transaction. */
  atomically<T>(work: (store: SsoProvidersRepository) => Promise<T>): Promise<T>;
}
