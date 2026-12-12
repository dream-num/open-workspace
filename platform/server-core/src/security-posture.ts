import { token } from "./module.ts";

/*
 * Security posture signal registry (BP31):
 * modules (identity, organization, mail) register live read-only posture probes here at startup so
 * `modules/admin` can evaluate organization and deployment security posture without direct module imports.
 */

export interface IdentityPostureSignal {
  ssoProviderCount: number;
  enabledSsoProviderCount: number;
  scimActiveTokenCount: number;
  ownAccountsEnabled: boolean;
  deploymentUrlHttps: boolean;
  mfaEnrolledCount?: number;
  totalOwnAccounts?: number;
}

export interface OrganizationPostureSignal {
  activeMembers: number;
  activeAdmins: number;
  activeOwners: number;
  verifiedDomains: number;
  trustedDomainsCount: number;
  joinPolicy: "invitation" | "domain" | "anyone";
}

export interface MailPostureSignal {
  nativeMailMode: string;
  configuredDomains: number;
  dkimReadyDomains: number;
  spfReadyDomains: number;
  dmarcReadyDomains: number;
}

export interface PostureSignals {
  registerIdentity(probe: (workspace: string) => Promise<IdentityPostureSignal>): void;
  registerOrganization(probe: (workspace: string) => Promise<OrganizationPostureSignal>): void;
  registerMail(probe: (workspace: string) => Promise<MailPostureSignal>): void;
  identity(workspace: string): Promise<IdentityPostureSignal | undefined>;
  organization(workspace: string): Promise<OrganizationPostureSignal | undefined>;
  mail(workspace: string): Promise<MailPostureSignal | undefined>;
}

export function postureSignals(): PostureSignals {
  let identityProbe: ((workspace: string) => Promise<IdentityPostureSignal>) | undefined;
  let organizationProbe: ((workspace: string) => Promise<OrganizationPostureSignal>) | undefined;
  let mailProbe: ((workspace: string) => Promise<MailPostureSignal>) | undefined;
  return {
    registerIdentity(probe) { identityProbe = probe; },
    registerOrganization(probe) { organizationProbe = probe; },
    registerMail(probe) { mailProbe = probe; },
    identity: (workspace) => identityProbe ? identityProbe(workspace) : Promise.resolve(undefined),
    organization: (workspace) => organizationProbe ? organizationProbe(workspace) : Promise.resolve(undefined),
    mail: (workspace) => mailProbe ? mailProbe(workspace) : Promise.resolve(undefined),
  };
}

export const POSTURE_SIGNALS = token<PostureSignals>("workspace.posture-signals", "live security posture signal probes across modules");
