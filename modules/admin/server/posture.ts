import { passwordPolicyKeys, signInRequirementKeys } from "@open-workspace/core/accounts";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  gradeForPostureScore, securityPostureCapability, type PostureCategory, type PostureSeverity,
  type SecurityPostureCheck, type SecurityPostureReport,
} from "@open-workspace/core/security-posture";
import { sessionSettingKeys } from "@open-workspace/core/session-control";
import { transportSettingKeys } from "@open-workspace/core/transport";
import { trustedDomainSettingKeys } from "@open-workspace/core/trusted-domains";
import { grantedAdminPrivilege } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Config } from "@open-workspace/server-core/config";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { PostureSignals } from "@open-workspace/server-core/security-posture";

/*
 * Security posture recommendations (BP31):
 * evaluates live deployment & organization security controls via `CONFIGURATION`, `POSTURE_SIGNALS`,
 * and `RETENTION_PORT`, producing a weighted 0-100 posture score, grade, and prioritized remediation links.
 */

const SEVERITY_ORDER: Record<PostureSeverity, number> = { high: 0, medium: 1, low: 2 };
const STATUS_ORDER: Record<SecurityPostureCheck["status"], number> = { action_needed: 0, pass: 1, not_applicable: 2 };

export interface SecurityPostureOptions {
  configuration: ConfigurationService;
  config: Config;
  signals?: PostureSignals;
  retention?: RetentionPort;
  now?: () => number;
}

export function securityPostureCapabilities(options: SecurityPostureOptions): Capability[] {
  const { configuration, config, signals, retention } = options;
  const clock = options.now ?? (() => Date.now());

  const readSetting = async <T extends ConfigValue,>(key: string, workspace: string, fallback: T): Promise<T> => {
    try {
      const val = await configuration.value<T>(key, { organization: workspace });
      return val === undefined || val === null ? fallback : val;
    } catch {
      return fallback;
    }
  };

  return [{
    definition: securityPostureCapability,
    run: async (rawInput, context: ExecutionContext): Promise<SecurityPostureReport> => {
      if (!administers(context.role) && !context.scopes.includes("admin") && !grantedAdminPrivilege(context)) {
        throw new WorkspaceError("forbidden", "Only organization administrators can view security posture recommendations.");
      }
      const input = (rawInput ?? {}) as { category?: PostureCategory; severity?: PostureSeverity };
      const workspace = context.workspace;

      const [
        secondStep,
        securityKey,
        pwMinLength,
        pwStrong,
        pwReuse,
        requireEncrypted,
        webSessionHours,
        appSessionHours,
        trustedDomainsOnly,
        spamFilter,
        virusScan,
        blockExec,
        nativeMailMode,
        identitySignal,
        orgSignal,
        mailSignal,
        retentionRules,
        retentionHolds,
      ] = await Promise.all([
        readSetting<string>(signInRequirementKeys.secondStep, workspace, "optional"),
        readSetting<string>(signInRequirementKeys.securityKey, workspace, "optional"),
        readSetting<number>(passwordPolicyKeys.minLength, workspace, 8),
        readSetting<boolean>(passwordPolicyKeys.strong, workspace, true),
        readSetting<boolean>(passwordPolicyKeys.reuse, workspace, false),
        readSetting<boolean>(transportSettingKeys.requireEncrypted, workspace, false),
        readSetting<number>(sessionSettingKeys.web, workspace, 336),
        readSetting<number>(sessionSettingKeys.apps, workspace, 16),
        readSetting<boolean>(trustedDomainSettingKeys.only, workspace, false),
        readSetting<boolean>("mail.security.spamFilterEnabled", workspace, true),
        readSetting<boolean>("mail.security.virusScanEnabled", workspace, true),
        readSetting<boolean>("mail.security.blockExecutableAttachments", workspace, true),
        readSetting<string>("mail.native.mode", workspace, "off"),
        signals?.identity(workspace).catch(() => undefined),
        signals?.organization(workspace).catch(() => undefined),
        signals?.mail(workspace).catch(() => undefined),
        retention ? retention.listRules(context).catch(() => []) : Promise.resolve([]),
        retention ? retention.listHolds(context).catch(() => []) : Promise.resolve([]),
      ]);

      const deploymentHttps = Boolean(config.url && config.url.toLowerCase().startsWith("https://"));
      const mfaEnforced = secondStep === "required" || securityKey === "required";
      const ssoEnabled = (identitySignal?.enabledSsoProviderCount ?? 0) > 0 || Boolean(config.oidc.issuer);
      const pwStrongEnough = pwMinLength >= 12 && pwStrong && !pwReuse;
      const sessionsTight = webSessionHours <= 168 && appSessionHours <= 24;
      const activeMembers = orgSignal?.activeMembers ?? 1;
      const activeAdmins = orgSignal?.activeAdmins ?? 1;
      const joinPolicy = orgSignal?.joinPolicy ?? "invitation";
      const excessiveAdmins = activeMembers >= 5 && (activeAdmins / activeMembers > 0.4 || activeAdmins > 10);
      const adminHygienePass = joinPolicy !== "anyone" && !excessiveAdmins;
      const scimActive = (identitySignal?.scimActiveTokenCount ?? 0) > 0;
      const hasRetention = retentionRules.length > 0 || retentionHolds.length > 0;

      const checks: SecurityPostureCheck[] = [
        {
          id: "auth.mfa",
          category: "authentication",
          severity: "high",
          status: mfaEnforced ? "pass" : "action_needed",
          title: "Enforce 2-Step Verification or hardware security keys",
          summary: mfaEnforced
            ? `2-Step Verification is ${secondStep} and security keys are ${securityKey}.`
            : "Members can sign in with a password alone without a required second authentication factor.",
          recommendation: "Require 2-Step Verification or hardware security keys for all members to block credential-stuffing and phishing attacks.",
          currentValue: `2-Step: ${secondStep}, Security keys: ${securityKey}`,
          remediationHref: "#/admin/p/identity.authentication",
          remediationCapability: "admin.setting.change",
          settingKey: signInRequirementKeys.secondStep,
          weight: 18,
        },
        {
          id: "transport.https",
          category: "transport",
          severity: "high",
          status: requireEncrypted && deploymentHttps ? "pass" : "action_needed",
          title: "Require encrypted HTTPS/TLS connections",
          summary: requireEncrypted && deploymentHttps
            ? "HTTPS is active and unencrypted requests are refused with HSTS enabled."
            : !requireEncrypted
              ? "The organization does not currently enforce encrypted connections (TLS/HSTS)."
              : "Require encrypted connections is on, but WORKSPACE_URL is not configured with https://.",
          recommendation: "Serve the workspace over HTTPS and enable Require encrypted connections so all sign-ins, API calls, and SCIM requests enforce TLS.",
          currentValue: `Enforced: ${requireEncrypted ? "on" : "off"}, Deployment URL: ${deploymentHttps ? "https" : "http"}`,
          remediationHref: "#/admin/p/identity.transport",
          remediationCapability: "admin.setting.change",
          settingKey: transportSettingKeys.requireEncrypted,
          weight: 16,
        },
        {
          id: "auth.password_policy",
          category: "authentication",
          severity: "high",
          status: pwStrongEnough ? "pass" : "action_needed",
          title: "Strengthen organization password policy",
          summary: pwStrongEnough
            ? `Minimum length is ${pwMinLength} characters with strong password checks enabled and reuse blocked.`
            : `Minimum length is ${pwMinLength} characters (recommended: >= 12), strong checks: ${pwStrong ? "on" : "off"}, reuse allowed: ${pwReuse ? "yes" : "no"}.`,
          recommendation: "Set minimum password length to at least 12 characters, enforce strong passwords, and disallow password reuse.",
          currentValue: `Min length: ${pwMinLength}, Strong: ${pwStrong ? "on" : "off"}, Reuse: ${pwReuse ? "allowed" : "blocked"}`,
          remediationHref: "#/admin/p/identity.passwords",
          remediationCapability: "admin.setting.change",
          settingKey: passwordPolicyKeys.minLength,
          weight: 14,
        },
        {
          id: "auth.sso",
          category: "authentication",
          severity: "medium",
          status: ssoEnabled ? "pass" : "action_needed",
          title: "Configure enterprise Single Sign-On (OIDC or SAML 2.0)",
          summary: ssoEnabled
            ? `${identitySignal?.enabledSsoProviderCount ?? 0} organization SSO provider(s) enabled${config.oidc.issuer ? " plus deployment OIDC" : ""}.`
            : "No external SAML 2.0 or OIDC identity provider is currently enabled for this organization.",
          recommendation: "Connect Okta, Microsoft Entra ID, or Google Workspace via SAML 2.0 or OIDC in Single sign-on for centralized identity lifecycle control.",
          currentValue: ssoEnabled ? "Configured" : "Not configured",
          remediationHref: "#/admin/p/identity.sso",
          remediationCapability: "identity.sso.provider.create",
          weight: 10,
        },
        {
          id: "sharing.trusted_domains",
          category: "sharing",
          severity: "medium",
          status: trustedDomainsOnly ? "pass" : "action_needed",
          title: "Restrict external sharing and guest invitations to trusted domains",
          summary: trustedDomainsOnly
            ? `External sharing is restricted to verified and trusted partner domains (${orgSignal?.trustedDomainsCount ?? 0} partner domain(s)).`
            : "Members can share files, invite guests, and message any external domain.",
          recommendation: "Turn on Trusted partner domains to prevent accidental data leakage to unapproved external domains.",
          currentValue: trustedDomainsOnly ? `Trusted domains only (${orgSignal?.trustedDomainsCount ?? 0} listed)` : "Unrestricted external domains",
          remediationHref: "#/admin/p/organization.trustedDomains",
          remediationCapability: "admin.setting.change",
          settingKey: trustedDomainSettingKeys.only,
          weight: 10,
        },
        {
          id: "directory.admin_hygiene",
          category: "directory",
          severity: "high",
          status: adminHygienePass ? "pass" : "action_needed",
          title: "Enforce least-privilege administrator roles and controlled join policy",
          summary: adminHygienePass
            ? `Join policy is "${joinPolicy}" with ${activeAdmins} active administrator(s) out of ${activeMembers} active member(s).`
            : joinPolicy === "anyone"
              ? "Organization join policy is set to 'anyone', allowing any authenticated account to join automatically."
              : `${activeAdmins} of ${activeMembers} active members hold organization administrator privileges.`,
          recommendation: "Keep join policy restricted to invitation or verified domain, and limit organization administrator roles to dedicated IT operators.",
          currentValue: `Join policy: ${joinPolicy}, Admins: ${activeAdmins}/${activeMembers}`,
          remediationHref: "#/admin/p/organization.users",
          remediationCapability: "organization.member.update",
          weight: 10,
        },
        {
          id: "auth.session_lifetime",
          category: "authentication",
          severity: "medium",
          status: sessionsTight ? "pass" : "action_needed",
          title: "Bound web and connected-app session lifetimes",
          summary: sessionsTight
            ? `Web sessions expire after ${webSessionHours}h and connected-app sessions after ${appSessionHours}h.`
            : `Web session lifetime is ${webSessionHours}h (recommended: <= 168h) and app session lifetime is ${appSessionHours}h (recommended: <= 24h).`,
          recommendation: "Shorten web session lifetime to 7 days (168 hours) or less and connected-app session lifetime to 24 hours or less.",
          currentValue: `Web: ${webSessionHours}h, Connected apps: ${appSessionHours}h`,
          remediationHref: "#/admin/p/identity.sessions",
          remediationCapability: "admin.setting.change",
          settingKey: sessionSettingKeys.web,
          weight: 8,
        },
        {
          id: "mail.security",
          category: "mail",
          severity: "medium",
          status: (() => {
            const filtersGood = spamFilter && virusScan && blockExec;
            if (nativeMailMode === "off" && !mailSignal?.configuredDomains) {
              return filtersGood ? "pass" : "action_needed";
            }
            const dnsGood = !mailSignal || mailSignal.configuredDomains === 0
              || (mailSignal.dkimReadyDomains >= mailSignal.configuredDomains
                && mailSignal.spfReadyDomains >= mailSignal.configuredDomains
                && mailSignal.dmarcReadyDomains >= mailSignal.configuredDomains);
            return filtersGood && dnsGood ? "pass" : "action_needed";
          })(),
          title: "Verify Mail security filtering and SPF/DKIM/DMARC protection",
          summary: (spamFilter && virusScan && blockExec)
            ? `Spam filtering, virus scanning, and executable attachment blocking are enabled${mailSignal && mailSignal.configuredDomains > 0 ? ` (${mailSignal.dkimReadyDomains}/${mailSignal.configuredDomains} domains DKIM/SPF/DMARC verified)` : ""}.`
            : `Mail protection gaps detected (spam: ${spamFilter ? "on" : "off"}, virus scan: ${virusScan ? "on" : "off"}, block executables: ${blockExec ? "on" : "off"}).`,
          recommendation: "Keep spam filtering, malware scanning, and executable attachment blocking enabled, and verify SPF, DKIM, and DMARC records for all mail domains.",
          currentValue: `Spam: ${spamFilter ? "on" : "off"}, Virus: ${virusScan ? "on" : "off"}, Block executables: ${blockExec ? "on" : "off"}`,
          remediationHref: "#/admin/p/mail.settings",
          remediationCapability: "admin.setting.change",
          settingKey: "mail.security.spamFilterEnabled",
          weight: 8,
        },
        {
          id: "governance.retention",
          category: "governance",
          severity: "medium",
          status: hasRetention ? "pass" : "action_needed",
          title: "Configure data retention rules or legal holds",
          summary: hasRetention
            ? `${retentionRules.length} retention rule(s) and ${retentionHolds.length} active legal hold(s) configured.`
            : "No retention rules or legal holds are configured for this organization.",
          recommendation: "Define organization retention policies or legal holds in Admin > Security > Retention to meet compliance and discovery requirements.",
          currentValue: `Rules: ${retentionRules.length}, Holds: ${retentionHolds.length}`,
          remediationHref: "#/admin/p/console.retention",
          remediationCapability: "admin.retention.rule.create",
          weight: 6,
        },
        {
          id: "directory.scim",
          category: "directory",
          severity: "low",
          status: scimActive ? "pass" : "action_needed",
          title: "Automate user offboarding with inbound SCIM 2.0",
          summary: scimActive
            ? `${identitySignal?.scimActiveTokenCount} active SCIM 2.0 provisioning token(s) configured.`
            : "No inbound SCIM 2.0 provisioning token is active; employee offboarding relies on manual suspension.",
          recommendation: "Create a scoped SCIM 2.0 bearer token and connect Okta, Microsoft Entra ID, or Google Cloud Identity so deactivated employees lose sessions immediately.",
          currentValue: scimActive ? `${identitySignal?.scimActiveTokenCount} active token(s)` : "Not configured",
          remediationHref: "#/admin/p/identity.scim",
          remediationCapability: "identity.scim.token.create",
          weight: 4,
        },
      ];

      // Compute weighted score across ALL applicable checks before applying optional view filters.
      const applicable = checks.filter((check) => check.status !== "not_applicable");
      const totalWeight = applicable.reduce((sum, check) => sum + check.weight, 0);
      const passedWeight = applicable.filter((check) => check.status === "pass").reduce((sum, check) => sum + check.weight, 0);
      const score = totalWeight > 0 ? Math.round((passedWeight / totalWeight) * 100) : 100;

      const filtered = checks
        .filter((check) => (!input.category || check.category === input.category) && (!input.severity || check.severity === input.severity))
        .sort((left, right) =>
          STATUS_ORDER[left.status] - STATUS_ORDER[right.status]
          || SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity]
          || right.weight - left.weight);

      return {
        workspace,
        evaluatedAt: clock(),
        score,
        grade: gradeForPostureScore(score),
        summary: {
          total: checks.length,
          passed: checks.filter((c) => c.status === "pass").length,
          actionNeeded: checks.filter((c) => c.status === "action_needed").length,
          notApplicable: checks.filter((c) => c.status === "not_applicable").length,
          highRiskOpen: checks.filter((c) => c.status === "action_needed" && c.severity === "high").length,
          mediumRiskOpen: checks.filter((c) => c.status === "action_needed" && c.severity === "medium").length,
          lowRiskOpen: checks.filter((c) => c.status === "action_needed" && c.severity === "low").length,
        },
        checks: filtered,
      };
    },
  }];
}
