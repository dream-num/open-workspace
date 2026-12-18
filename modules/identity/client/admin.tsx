import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { passwordPolicyKeys, signInRequirementKeys } from "@open-workspace/core/accounts";
import { sessionSettingKeys } from "@open-workspace/core/session-control";
import { transportSettingKeys } from "@open-workspace/core/transport";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * The identity module's pages in the Admin console, where Google's console has them: Security › Authentication,
 * Security › Password management, Security › Session control,
 * Security › API controls › App access control, and Apps › Web and mobile apps for the tools people sign in to with their workspace account (K8);
 * and Connections › Chat platforms, which Google's console has no place for.
 * The capabilities behind them (modules/identity/server/apps.ts, openid.ts) decide what the caller may do.
 */
export const identityPages: AdminPage[] = [
  { id: "identity.sharedagents", section: "apps", name: "Shared agents", messages: "identity", order: 46,
    privileges: { organization: [ids.identitySharedAgentsManage, ids.identityServiceAccountsManage], department: [ids.identitySharedAgentsManage] },
    Page: lazy(() => import("./SharedAgents")) },
  // Security › Session control, for Google's "Google session control" and "Google Cloud session control" (BP18).
  // Security › Authentication, for Google's 2-Step Verification and security-key policy (BP18); it takes the console's
  // placeholder of the same id.
  { id: "identity.authentication", section: "security", name: "Authentication", messages: "identity", order: 10, privileges: { organization: [ids.identityAppsManage] }, Page: lazy(() => import("./Authentication")),
    managedSettings: Object.values(signInRequirementKeys) },
  // Security › Password management, for Google's password policy and its password report (BP18).
  { id: "identity.passwords", section: "security", name: "Password management", messages: "identity", order: 15, privileges: { organization: [ids.identityAppsManage] }, Page: lazy(() => import("./Passwords")),
    managedSettings: Object.values(passwordPolicyKeys) },
  { id: "identity.sessions", section: "security", name: "Session control", messages: "identity", order: 25, privileges: { organization: [ids.identitySessionsManage] }, Page: lazy(() => import("./SessionControl")),
    managedSettings: Object.values(sessionSettingKeys) },
  // Security › Encrypted connections, for requiring TLS on sign-ins and API calls (BP18, ADP-030).
  { id: "identity.transport", section: "security", name: "Encrypted connections", messages: "identity", order: 28, privileges: { organization: [ids.identityTransportRead] }, Page: lazy(() => import("./EncryptedConnections")),
    managedSettings: Object.values(transportSettingKeys) },
  // Security › Single sign-on, for external OIDC/SAML 2.0 identity providers and workspace OIDC relying-party apps (BP18, ADP-060).
  { id: "identity.sso", section: "security", name: "Single sign-on", messages: "identity", order: 29, privileges: { organization: [ids.identitySsoManage] }, Page: lazy(() => import("./SingleSignOn")) },
  // Security › SCIM provisioning, for inbound SCIM 2.0 directory sync tokens (Okta, Entra ID, Google Cloud Identity; BP31).
  { id: "identity.scim", section: "security", name: "SCIM provisioning", messages: "identity", order: 32, privileges: { organization: [ids.identityScimManage] }, Page: lazy(() => import("./ScimProvisioning")) },
  { id: "security.apps", section: "security", name: "App access control", messages: "identity", order: 30, privileges: { organization: [ids.identityAppsManage] }, Page: lazy(() => import("./Apps")) },
  // Apps › Web and mobile apps, where Google's console keeps the custom apps people sign in to with their account (K8).
  { id: "apps.web", section: "apps", name: "Web and mobile apps", messages: "identity", order: 20, privileges: { organization: [ids.identitySsoManage] }, Page: lazy(() => import("./SignInApps")) },
  // Admin › Connections › Chat platforms (decision 0071; the owner gave Connections a section of its own on 2026-11-28):
  // the apps installed on chat platforms and the targets, beside automation's Outside services and agents.
  { id: "identity.platforms", section: "connections", name: "Chat platforms", messages: "identity", order: 10, privileges: { organization: [ids.identityAppsManage] }, Page: lazy(() => import("./ChatPlatforms")) },
];
