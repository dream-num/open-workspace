import { personInPerson, startingLists } from "@open-workspace/core/agent-delegation";
import { translateSettings } from "@open-workspace/core/configuration";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import settingsZhCN from "./settings.zh-CN.ts";
import type { WorkspaceSummary } from "@open-workspace/core/organization";
import { CAPABILITIES, contextFor, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { SETUP_PROBES } from "@open-workspace/server-core/setup";
import { principalSetup } from "@open-workspace/server-core/setup-session";
import { personalOnboardingChanged, platformSteps, type SetupStepDeclaration } from "@open-workspace/core/setup";
import { grantCapabilities, grantNarrowed, grantCreated, grantRevoked, grantSettings } from "./grants.ts";
import { organizationGrantRevoked } from "@open-workspace/core/developer";
import { serviceAccountEvents } from "@open-workspace/core/service-account";
import { isFeedbackChannel, type FeedbackChannel } from "@open-workspace/core/ai-feedback";
import { AI_FEEDBACK_PORT } from "@open-workspace/server-core/ai-feedback";
import { ADMIN_PRIVILEGES, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { AUDIT_LOG, type AuditRepository } from "@open-workspace/server-core/audit";
import { HANDOVERS } from "@open-workspace/server-core/handovers";
import { sharedAgents } from "./shared-agents.ts";
import { SERVICE_ACCOUNTS, type ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { SERVICE_ACCOUNT_RESOURCE } from "@open-workspace/core/service-account";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { AGENT_DELEGATIONS, DELEGATION_POLICY, HOST_ACTS, hostActs } from "@open-workspace/server-core/agent-delegations";
import { agentDelegations, delegationEvents, noDelegations } from "./delegations.ts";
import { delegationCapabilities } from "./delegation-capabilities.ts";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { FEATURE_SUITES } from "@open-workspace/server-core/feature-suites";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { chatPlatformEvents, platformLinkEvents } from "@open-workspace/core/chat-platform-installations";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import { KEPT_CONNECTIONS, OUTSIDE_SOCKET, openPublicSocket } from "@open-workspace/server-core/kept-connections";
import { OUTSIDE_TRANSPORT } from "@open-workspace/server-core/outside-transport";
import { TASKS } from "@open-workspace/server-core/tasks";
import { chatPlatformSender } from "./chat-platform-sender.ts";
import { CHAT_PRIVATE_INBOX } from "@open-workspace/server-core/chat-targets";
import { chatTargets } from "./chat-targets.ts";
import { CHAT_TARGET_REPOSITORY } from "./chat-targets-repository.ts";
import { chatTargetEvents } from "@open-workspace/core/chat-platform-targets";
import { CHAT_FORWARD_DISPATCH, CHAT_TARGETS, type ChatTargets } from "@open-workspace/server-core/chat-targets";
import { TIME } from "@open-workspace/server-core/time";
import { CHAT_PLATFORM_REPOSITORY, chatDeliveryRetention, platformLinkLifetime, platformTaskInputHours } from "./chat-platform-repository.ts";
import { installationCapabilities } from "./chat-platform-installations.ts";
import { CHAT_PRIVATE_SEND, linkCapabilities, type SendPrivate } from "./chat-platform-links.ts";
import { servePlatformLinkPage } from "./chat-platform-link-routes.ts";
export { CHAT_PRIVATE_SEND } from "./chat-platform-links.ts";
import { PLATFORM_GRANT_REPOSITORY } from "./chat-platform-grants-repository.ts";
import { platformReplyGrants } from "./chat-platform-deliveries.ts";
import { platformGrantServices, registerPlatformGrants } from "./chat-platform-grants.ts";
import { platformAgentRunServices, registerPlatformAgentRuns } from "./chat-platform-agent-runs.ts";
import { platformScheduleServices, registeredPlatformScheduleEvents, registerPlatformSchedules } from "./chat-platform-schedules.ts";
import { recordPrivatePair } from "./chat-private-pairs.ts";
import { privateConversationWorkers } from "./chat-private-events.ts";
import { privateRevisionWorker } from "./chat-private-revisions.ts";
import { chatPlatformReceiver, serveChatPlatformEvents } from "./chat-platform-receiver.ts";
import { keptChatConnections } from "./chat-platform-connections.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { routes, SIGN_IN_ERROR, type Principal, type Session, type SignInError, type User } from "@open-workspace/core/api";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { suiteDisabledReason } from "@open-workspace/core/feature-suites";
import type { Config } from "@open-workspace/server-core/config";
import { cookie, readCookie } from "@open-workspace/server-core/cookies";
import { IDENTITY, LOCAL_USER, type Identity } from "@open-workspace/server-core/identity";
import { ACCOUNT_ADDRESSES, chosen, MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { CONFIGURATION, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { SettingError, type RunningModule, type ServerContext, type ServerModule, type Services } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { appCapabilities, appSettings, appsServer } from "./apps.ts";
import { endTrustsWhenOff, trustCapabilities, trustEvents, trustSettings } from "./trust.ts";
import { join } from "node:path";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { MENTIONABLE, type Mentionable } from "@open-workspace/server-core/mentionable";
import { MENTION_TASK_RECORD, TASK_BEARER, TASK_CREDENTIALS, type AuthenticateTaskBearer, type ReadMentionTask, type TaskCredentials } from "@open-workspace/server-core/task-credentials";
import { grantStore } from "./grant-store.ts";
import { APPS_REPOSITORY, type AppsRepository } from "./apps-repository.ts";
import { oidcProvider } from "./oidc.ts";
import type { SignInProvider } from "./provider.ts";
import { ACCOUNTS_REPOSITORY, type AccountsRepository, type ExternalIdentity, type SessionHolder, type SignInWay } from "./repository.ts";
import { serviceAccountSettings } from "./service-accounts.ts";
import { ownAccounts, ownAccountSettings } from "./own-accounts.ts";
import { accountCapabilities, accountEvents, OWN_ACCOUNTS } from "@open-workspace/core/accounts";
import { activationService } from "./activation.ts";
import { profileAndOnboardingService, profileSettings } from "./profile-onboarding.ts";
import { secretKey, SECRETS, type SecretStore } from "@open-workspace/server-core/config/secrets";
import { OUTBOUND_MAIL, type OutboundMail } from "@open-workspace/server-core/outbound-mail";
import { agentAccounts } from "./agents.ts";
import { myAgentEvents, myAgents } from "./my-agents.ts";
import { INSIDE_AGENT_FEED } from "@open-workspace/server-core/agent-feed";
import { signInServiceSettings } from "./openid.ts";
import { signInServiceEvents } from "@open-workspace/core/sign-in-service";
import { ssoProviderEvents } from "@open-workspace/core/sso";
import { scimEvents } from "@open-workspace/core/scim";
import { ACCOUNT_PROVISIONING, SCIM_DIRECTORY, type ScimDirectory } from "@open-workspace/server-core/scim";
import { POSTURE_SIGNALS } from "@open-workspace/server-core/security-posture";
import { createAccountProvisioning, scimService, scimSettings } from "./scim.ts";
import { orgSsoService } from "./sso-providers.ts";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { checkLogoutToken, LogoutTokenError, seenTokens } from "./back-channel.ts";
import { browserEvents } from "@open-workspace/core/protection";
import { BROWSER_KEYS, principalBrowser, type BrowserKeys } from "@open-workspace/server-core/browsers";
import { browserSettings, browsersServer } from "./browsers.ts";
import { SEEN_EVERY, sessionControl, sessionLifetimes, sessionSettings } from "./session-control.ts";
import { sessionEvents } from "@open-workspace/core/session-control";
import { serveSessionControlFixture } from "./session-control-fixture.ts";
import { isSecurityKey, requirementSettings, signInRequirements, type OwedAnswer } from "./sign-in-requirements.ts";
import { passwordPolicySettings } from "./password-policy.ts";
import { createTransportPolicy, transportCapabilityList, transportSettings } from "./transport.ts";
import { principalTransport, type TransportRequest } from "@open-workspace/server-core/transport";

/*
 * Accounts: who the people of a shared workspace are, and the sessions that say a browser is one of them.
 *
 * Signing in goes away and comes back. The browser is sent to a provider with an attempt remembered here,
 * the provider sends it back with an answer, and when the answer checks out the person gets a session: a
 * random token in a cookie, of which the database keeps only the hash. From then on `identify` reads that
 * cookie for every route, tool and collaboration call alike.
 *
 * A person is known by the pair their provider gives, issuer and subject. The name, address and picture are
 * taken from the provider at every sign-in, so a change there shows here.
 */

/** The longest a session lives, whatever an organization sets: the most `identity.sessionMaxHours` allows. */
const SESSION_LIFE = 30 * 24 * 60 * 60 * 1000;
/** What a session that ended for its organization's maximum, or by the provider's word, is recorded as (ENT-011, ENT-015). */
export const SESSION_ENDED_AUDIT = "identity.session.end";
/** The address apps/api/src/installation.ts keeps for N0's console administrator, who has no account of the workspace's own. */
const INSTALLATION_ADMINISTRATOR = "local installation administrator";

export { sessionSettings } from "./session-control.ts";
export { createAccountProvisioning } from "./scim.ts";
export { OAUTH_CONSENT_AUDIT, OAUTH_TOKEN_AUDIT } from "./apps.ts";
export {
  ACTIVATION_COMPLETE_AUDIT, PASSKEY_ADD_AUDIT, PASSKEY_SIGN_IN_AUDIT, PASSWORD_SET_AUDIT, PASSWORD_SIGN_IN_AUDIT,
  SECOND_STEP_ENABLE_AUDIT, SECOND_STEP_SIGN_IN_AUDIT,
} from "./own-accounts.ts";
/** How long someone may take at the provider before the attempt is forgotten. */
const ATTEMPT_LIFE = 10 * 60 * 1000;

import { chatPlatformNotices } from "./chat-platform-notices.ts";
export { queuePlatformRequest } from "./chat-platform-sender.ts";

const planned = ["password", "oauth2", "saml"];
/** Where a provider posts its logout tokens: beside the address it sends people back to. */
export const backChannelLogout = (method: string) => `${routes.signIn(method)}/back-channel-logout`;
/** The ways to run with accounts: a company's provider alone, or accounts of the workspace's own with or without one. */
const WITH_ACCOUNTS = ["oidc", "accounts"];
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Why a sign-in that the provider accepted does not become a session. */
class Refused extends Error {
  readonly reason: SignInError;
  constructor(reason: SignInError) {
    super(reason);
    this.reason = reason;
  }
}

/** The first step of the set-up (FR1, SET-010): nobody but the link's holder gets in until it is done. */
export const administratorStep: SetupStepDeclaration = {
  id: platformSteps.administrator, order: 10, required: true, scope: "deployment",
  title: "The administrator and the organization",
  description: "Who administers the workspace and how they sign in, the organization's name, and its language, formats and time zone.",
  capabilities: ["identity.setup.administrator"],
};

/**
 * Accounts as a module: it needs the store of accounts and provides who is asking. The server entry loads it
 * when WORKSPACE_AUTH asks for accounts, and binds the local person otherwise. Which organizations someone belongs
 * to is the organization module's to say (MEMBERSHIPS); a server started without it puts everyone in its first
 * organization as a member, as a deployment was before it had organizations.
 */
export function accountModule(installation?: InstallationSessions): ServerModule {
  return {
    manifest: {
      id: "identity", version: "0.1.0", platform: 1, essential: true, requires: [ACCOUNTS_REPOSITORY], optional: [{ ...HANDOVERS, lookup: "on-use" }, CHAT_PRIVATE_INBOX, { ...CHAT_FORWARD_DISPATCH, lookup: "on-use" }, { ...AI_FEEDBACK_PORT, lookup: "on-use" }, SETUP_PROBES, SERVER_SKILLS, CAPABILITIES, FEATURE_SUITES, MEMBERSHIPS, ADMIN_PRIVILEGES, { ...SCIM_DIRECTORY, lookup: "on-use" }, POSTURE_SIGNALS, APPS_REPOSITORY, CONFIGURATION, EVENTS, AUDIT_LOG, SECRETS, OUTBOUND_MAIL, CHAT_PLATFORMS, CHAT_PLATFORM_REPOSITORY, CHAT_TARGET_REPOSITORY, PLATFORM_GRANT_REPOSITORY, LOCALIZATION, TIME, OUTSIDE_TRANSPORT, KEPT_CONNECTIONS, OUTSIDE_SOCKET, TASKS, REQUESTS, INSIDE_AGENT_FEED, MENTION_TASK_RECORD, { ...MENTIONABLE, lookup: "on-use" }, { ...AUTHORIZATION, lookup: "on-use" }, DELEGATION_POLICY],
      provides: [IDENTITY, SERVICE_ACCOUNTS, AGENT_ACCOUNTS, BROWSER_KEYS, CHAT_PRIVATE_SEND, CHAT_TARGETS, TASK_CREDENTIALS, TASK_BEARER, ACCOUNT_ADDRESSES, ACCOUNT_PROVISIONING, AGENT_DELEGATIONS, HOST_ACTS],
      configuration: translateSettings([chatDeliveryRetention, platformLinkLifetime, platformTaskInputHours, ...grantSettings, ...trustSettings, ...appSettings, ...serviceAccountSettings, ...ownAccountSettings, ...profileSettings, ...signInServiceSettings, ...sessionSettings, ...requirementSettings, ...passwordPolicySettings, ...transportSettings, ...browserSettings, ...scimSettings], { "zh-CN": settingsZhCN }),
      setup: [administratorStep],
      events: [...Object.values(chatPlatformEvents), ...Object.values(chatTargetEvents), ...Object.values(platformLinkEvents), ...registeredPlatformScheduleEvents, grantNarrowed, grantCreated, grantRevoked, ...Object.values(trustEvents), organizationGrantRevoked, ...myAgentEvents, ...Object.values(serviceAccountEvents), ...Object.values(accountEvents), personalOnboardingChanged, ...Object.values(signInServiceEvents), ...Object.values(ssoProviderEvents), ...Object.values(scimEvents), ...Object.values(browserEvents), ...Object.values(sessionEvents), ...Object.values(delegationEvents)],
      privileges: [
        {
          id: "identity.apps.manage",
          name: "Apps, grants & chat platforms",
          description: "Manages registered applications, OAuth client policies, user grants, chat platform installations, targets, schedules, and identity settings.",
          acts: ["read", "create", "edit", "delete", "rotate", "set_policy", "send_external", "revoke"],
          resourceKinds: ["identity.app", "identity.grant", "identity.grant.item", "identity.account", "workspace.catalog"],
          settingPrefixes: ["identity."],
          departmentScopable: false,
        },
        {
          id: "identity.sso.manage",
          name: "SSO providers & SAML/OIDC apps",
          description: "Creates, edits, rotates, and removes organization SSO identity providers and IdP service applications.",
          acts: ["read", "create", "edit", "delete", "rotate"],
          resourceKinds: ["identity.ssoprovider", "identity.ssoapp"],
          departmentScopable: false,
        },
        {
          id: "identity.scim.manage",
          name: "SCIM provisioning tokens",
          description: "Creates, lists, and revokes SCIM 2.0 directory provisioning bearer tokens and manages SCIM department tree ownership.",
          acts: ["read", "create", "revoke"],
          resourceKinds: ["identity.scim.token"],
          settingPrefixes: ["identity.scim."],
          departmentScopable: false,
        },
        {
          id: "identity.sharedagents.manage",
          name: "Shared agents",
          description: "Creates and manages shared agents and their maintainers in assigned units, without access to credentials.",
          acts: ["read", "create", "edit"],
          resourceKinds: ["identity.sharedagent"],
          departmentScopable: true,
        },
        {
          id: "identity.serviceaccounts.manage",
          name: "Service accounts",
          description: "Creates, updates, rotates, revokes, and audits organization service accounts and credentials.",
          acts: ["read", "create", "edit", "rotate", "revoke"],
          resourceKinds: ["identity.serviceaccount", "identity.activity"],
          departmentScopable: false,
        },
        {
          id: "identity.sessions.manage",
          name: "User session control",
          description: "Lists and ends active member sessions (org-wide or scoped to non-admin members within assigned departments).",
          acts: ["read", "revoke"],
          resourceKinds: ["identity.session"],
          departmentScopable: true,
        },
        {
          id: "identity.transport.read",
          name: "Transport security posture",
          description: "Inspects the organization's encrypted connections (HTTPS/TLS) posture and trusted proxy configuration.",
          acts: ["read"],
          resourceKinds: ["identity.transport"],
          departmentScopable: false,
        },
        {
          id: "identity.activations.manage",
          name: "Account activation codes",
          description: "Issues, lists, and revokes one-time member account activation codes and links for bulk employee onboarding.",
          acts: ["read", "create", "revoke"],
          resourceKinds: ["identity.credential"],
          capabilities: [
            accountCapabilities.issueActivationBatch.id,
            accountCapabilities.listActivations.id,
            accountCapabilities.revokeActivation.id,
          ],
          departmentScopable: false,
        },
      ],
      resourceRoles: [
        { resourceKind: "identity.account", label: "Sign-in account", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.credential", label: "Account credential", roles: [{ role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.session", label: "Sign-in session", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.transport", label: "Transport security posture", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.browser", label: "Approved browser", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.app", label: "Connected application", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.ssoapp", label: "SSO relying party app", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.ssoprovider", label: "External SSO provider", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.scim.token", label: "SCIM provisioning token", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.sharedagent", label: "Shared agent", roles: [{ role: "maintainer", coreRole: "editor" }, { role: "responsible", coreRole: "manager" }] },
        { resourceKind: "identity.serviceaccount", label: "Service account", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.signingkey", label: "Identity signing key", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.grant", label: "Application grant", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.grant.item", label: "Application grant item", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.agent", label: "Personal agent registration", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
        { resourceKind: "identity.activity", label: "Agent activity log", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
        { resourceKind: "identity.delegation", label: "Agent appointment", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      ],
    },
    start(context, services) {
      // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
      services.find(SERVER_SKILLS)?.add("identity", new URL("../skills/", import.meta.url));
      // The administrator's step is done once an administrator of the deployment can sign in: with an account of the
      // workspace's own that has a way in, or through the company's provider (FR1).
      const store = services.get(ACCOUNTS_REPOSITORY);
      services.find(SETUP_PROBES)?.derive(administratorStep.id, () => store.hasAdministratorSignIn());
      const catalog = services.find(CAPABILITIES);
      const apps = services.find(APPS_REPOSITORY);
      const repository = services.find(CHAT_PLATFORM_REPOSITORY);
      if (apps && catalog) catalog.registerGrantStore(platformReplyGrants(grantStore(apps), repository));
      // An organization that turns trusting terminals off ends every trust it had (trust.ts).
      const settings = services.find(CONFIGURATION);
      if (apps && settings) endTrustsWhenOff(settings, apps, { events: services.find(EVENTS), audit: services.find(AUDIT_LOG) });
      const signIn = accounts(context.config, services.get(ACCOUNTS_REPOSITORY), services.find(MEMBERSHIPS), {
        catalog, apps, configuration: services.find(CONFIGURATION), events: services.find(EVENTS), audit: services.find(AUDIT_LOG), installation,
        adminPrivileges: services.find(ADMIN_PRIVILEGES),
        secrets: services.find(SECRETS), mail: services.find(OUTBOUND_MAIL),
        readTask: async (workspace, task, purpose) => services.find(MENTION_TASK_RECORD)?.(workspace, task, purpose),
        mentionable: () => services.find(MENTIONABLE), authorization: () => services.find(AUTHORIZATION),
        scimDirectory: () => services.find(SCIM_DIRECTORY),
      });
      services.provide(IDENTITY, signIn.identity);
      services.provide(TASK_CREDENTIALS, signIn.taskCredentials);
      services.provide(TASK_BEARER, signIn.authenticateTask);
      services.provide(SERVICE_ACCOUNTS, signIn.serviceAccounts);
      services.provide(ACCOUNT_PROVISIONING, signIn.provisioning);
      services.find(POSTURE_SIGNALS)?.registerIdentity(async (workspace) => {
        const ssoList = await store.sso?.list(workspace) ?? [];
        const scimList = await store.scim?.listTokens(workspace) ?? [];
        const now = Date.now();
        return {
          ssoProviderCount: ssoList.length,
          enabledSsoProviderCount: ssoList.filter((entry) => entry.enabled).length,
          scimActiveTokenCount: scimList.filter((entry) => entry.revokedAt === undefined && (entry.expiresAt === undefined || entry.expiresAt > now)).length,
          ownAccountsEnabled: context.config.auth === "accounts",
          deploymentUrlHttps: Boolean(context.config.url?.toLowerCase().startsWith("https://")),
        };
      });
      // Whose verified address an address is: the organization module asks it to say which addresses are members' (AGP-020).
      const accountsStore = services.get(ACCOUNTS_REPOSITORY);
      services.provide(ACCOUNT_ADDRESSES, { accountsOf: (addresses: string[]) => accountsStore.verifiedAccounts(addresses) });
      // Those who answer for a service account decide what a rule asks first of it (decision 0056, AGP-033).
      if (apps) services.find(REQUESTS)?.registerManagers({
        type: SERVICE_ACCOUNT_RESOURCE,
        managedBy: async (caller) => (await apps.serviceAccountsIn(caller.workspace)).filter((account) => account.responsible === caller.actor.id && account.state === "active").map((account) => account.id),
        async people(workspace, id) {
          const account = await apps.serviceAccount(id);
          return account && account.workspace === workspace ? [account.responsible] : [];
        },
      });
      // People's approved browsers (EN2): without a store of them, no browser stands and none is approved.
      services.provide(BROWSER_KEYS, signIn.browsers ?? noBrowsers);
      // People's Workspace Agents: accounts bound to their person, which sign in nowhere (decision 0032).
      const agents = agentAccounts(services.get(ACCOUNTS_REPOSITORY), services.find(MEMBERSHIPS));
      services.provide(AGENT_ACCOUNTS, agents);
      const running = signIn.serve(context);
      const members = services.find(MEMBERSHIPS);
      const shared = apps && members && !installation ? sharedAgents(apps, members, services.find(ADMIN_PRIVILEGES), services.find(EVENTS)) : undefined;
      if (shared) {
        context.app.addHook("onReady", async () => shared.link(services.find(AUTHORIZATION), services.find(HANDOVERS)));
        running.capabilities = [...running.capabilities ?? [], ...shared.capabilities];
      }
      // Agents appointed to one place (AX1): kept beside the grants, ruled on in the pipeline, ended by what ends them.
      const kept = keepDelegations(context, services, { apps, agents, serviceAccounts: signIn.serviceAccounts });
      running.close = kept.close;
      running.capabilities = [...running.capabilities ?? [], ...kept.capabilities];
      // My agents (AGP-040): each person's agents, what each may do and what each did, from the grants and the audit
      // record kept here. Whoever runs the inside agent adds to it when asked, and is looked up only then.
      if (catalog) {
        running.capabilities = [...running.capabilities ?? [], ...myAgents({
          checkSharedActivity: shared?.checkActivity,
          registry: catalog, audit: services.find(AUDIT_LOG), apps, agents, memberships: services.find(MEMBERSHIPS) ?? everyoneInFirst, serviceAccounts: signIn.serviceAccounts,
          tasks: services.find(TASKS), events: services.find(EVENTS), feed: () => services.find(INSIDE_AGENT_FEED), mentionable: () => services.find(MENTIONABLE), configuration: services.find(CONFIGURATION),
          ...(kept.delegations ? { delegations: kept.delegations } : {}),
        }).capabilities];
      }
      const platforms = services.find(CHAT_PLATFORMS);
      const secrets = services.find(SECRETS);
      const events = services.find(EVENTS);
      const transport = services.find(OUTSIDE_TRANSPORT);
      const tasks = services.find(TASKS);
      const audit = services.find(AUDIT_LOG);
      if (repository && platforms && secrets && events && transport && tasks && audit) {
        const time = services.find(TIME);
        const chat = { repository, platforms, secrets, events, apps, configuration: services.find(CONFIGURATION), identity: signIn.identity,
          accounts: services.get(ACCOUNTS_REPOSITORY), grants: services.find(PLATFORM_GRANT_REPOSITORY), now: time ? () => Date.parse(time.now()) : Date.now };
        const sender = chatPlatformSender(chat, transport, tasks, audit);
        const sendPrivate: SendPrivate = (row, request, requestId = randomUUID()) =>
          sender.sendNow(row.id, request, { workspace: row.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "http", requestId });
        services.provide(CHAT_PRIVATE_SEND, sendPrivate);
        // Platforms that sign with keys they publish, or do not sign the speaker, are asked outside the transaction.
        let captureWrite: ReturnType<typeof chatTargets>["captureWrite"] | undefined;
        const reach = {
          transport,
          member: sender.member,
          writeProof: (...args: Parameters<NonNullable<typeof captureWrite>>) => captureWrite?.(...args) ?? Promise.resolve(),
          inbox: () => services.find(CHAT_PRIVATE_INBOX),
          async onFeedback({ row, feedback, account, requestId }: { row: { id: string; workspace: string; platform: string; installation: string }; feedback: { conversation: string; platformMessageId: string; verdict: "good" | "bad" }; account: string; requestId: string }) {
            const feedbackPort = services.find(AI_FEEDBACK_PORT);
            if (!feedbackPort) return;
            const linked = (await feedbackPort.resolveChatPlatformMessage(row.workspace, row.id, feedback.conversation, feedback.platformMessageId))
              ?? (await feedbackPort.resolveChatPlatformMessage(row.workspace, row.installation, feedback.conversation, feedback.platformMessageId));
            if (!linked) return;
            const memberships = services.find(MEMBERSHIPS);
            let role: ExecutionContext["role"] = "member";
            if (memberships) {
              const places = await memberships.of(account).catch(() => []);
              const found = places.find((p) => p.id === row.workspace);
              if (!found || found.role === "guest") return;
              role = found.role;
            }
            const channel: FeedbackChannel = isFeedbackChannel(row.platform) ? row.platform : "slack";
            const as: ExecutionContext = {
              workspace: row.workspace,
              role,
              actor: { kind: "person", id: account, name: account },
              scopes: ["read", "write"],
              channel: "http",
              requestId,
            };
            await feedbackPort.submitVerifiedPlatformFeedback(as, {
              outputId: linked.outputId,
              verdict: feedback.verdict,
              channel,
              outputKind: linked.outputKind,
              level: 2,
            });
          },
          async onStance({
            row,
            stance,
            account,
            requestId,
          }: {
            row: { id: string; workspace: string; platform: string; installation: string };
            stance: {
              decisionId: string;
              optionId: string;
              optionVersion: number;
              proposalId?: string;
              stance: "agree" | "disagree" | "agree_with_conditions" | "question";
              conditionText?: string;
              questionText?: string;
            };
            account: string;
            requestId: string;
          }) {
            const suites = services.find(FEATURE_SUITES);
            if (suites && !(await suites.isEnabled(row.workspace, "projects.governance"))) {
              throw new WorkspaceError("not_enabled", suiteDisabledReason("projects.governance"));
            }
            const registry = services.find(CAPABILITIES);
            if (!registry?.definitions().some((def) => def.id === "projects.stance.set")) return;
            const memberships = services.find(MEMBERSHIPS);
            let role: ExecutionContext["role"] = "member";
            if (memberships) {
              const places = await memberships.of(account).catch(() => []);
              const found = places.find((p) => p.id === row.workspace);
              if (!found || found.role === "guest") return;
              role = found.role;
            }
            // Invoke via SYSTEM_ACTOR with verified human `onBehalfOfUserId` so `projects.stance.set`
            // trusts the verified external `sourcePlatform` (impossible to spoof over HTTP/MCP) while
            // still enforcing every live decision & proposal-source read check as `account`.
            const as: ExecutionContext = {
              workspace: row.workspace,
              role,
              actor: SYSTEM_ACTOR,
              scopes: ["read", "write"],
              channel: "automation",
              requestId,
            };
            await registry.execute(
              "projects.stance.set",
              {
                decisionId: stance.decisionId,
                optionId: stance.optionId,
                optionVersion: stance.optionVersion,
                ...(stance.proposalId ? { proposalId: stance.proposalId } : {}),
                stance: stance.stance,
                ...(stance.conditionText ? { conditionText: stance.conditionText } : {}),
                ...(stance.questionText ? { questionText: stance.questionText } : {}),
                onBehalfOfUserId: account,
                sourcePlatform: row.platform,
              },
              as,
            );
          },
        };
        const refreshPrivatePosts = privateRevisionWorker(chat, tasks, sender, reach.inbox);
        events.subscribe({ name: "identity.privateChannelDelivery", types: [chatPlatformEvents.privateMessage.type], async handle(event) {
          const { installation, delivery } = event.data as { installation: string; delivery: string };
          const row = await repository.installation(event.workspace, installation);
          if (!row?.privateChannelMessages || row.state !== "active") return;
          const stored = await repository.delivery(installation, delivery);
          const post = stored?.privateMessage;
          if (!post || row.updatedAt !== post.installationRevision || row.installation !== post.message.installation) return;
          const inbox = reach.inbox();
          if (!inbox) return;
          const { conversation, message: outside, thread } = post.message;
          const parent = post.message.change ? outside : thread;
          const root = parent ? await repository.pairByOutside(installation, conversation, post.rule, parent) : undefined;
          if (post.message.change && !root) return;
          const connector = platforms.get(row.platform)?.conversations;
          if (!connector || "speaker" in post.message && post.message.speaker.platform !== row.platform) return;
          const native = await inbox.receive(event.workspace, { installation, conversation }, { ...post, platform: row.platform, platformName: connector.name }, post.message, root);
          if (native && !post.message.change) {
            const as: ExecutionContext = { workspace: event.workspace, actor: SYSTEM_ACTOR, channel: "automation",
              scopes: [], requestId: event.requestid, correlationId: event.correlationid, causationId: event.id };
            await recordPrivatePair(repository, events, as, { installation, conversation, rule: post.rule, outside, native });
            await refreshPrivatePosts(as, row);
          }
        } });
        serveChatPlatformEvents(context, chat, sendPrivate, chat.configuration, services.find(LOCALIZATION), reach);
        // Platforms that deliver over a connection the receiver opens are received by the workers (BRG-061).
        const keeper = services.find(KEPT_CONNECTIONS);
        const kept = keeper && keptChatConnections(chat, { keeper, sender, sendPrivate, holder: keeper.holder, socket: services.find(OUTSIDE_SOCKET) ?? openPublicSocket,
          receive: chatPlatformReceiver(chat, context.config.url, chat.configuration, services.find(LOCALIZATION), reach), log: message => context.app.log.warn(message) });
        const page = installation?.origin ?? context.config.url;
        if (page) servePlatformLinkPage(context, chat, new URL(page).origin, signIn.sessionCookie);
        running.capabilities = [...running.capabilities ?? [], ...installationCapabilities({ ...chat, sender, kept }, context.config), ...linkCapabilities(chat)];
        // Webhooks and the conversations installed apps reach, as targets people may send to (BR2, BRG-001 to BRG-006).
        const targets = services.find(CHAT_TARGET_REPOSITORY);
        if (targets) {
          privateConversationWorkers(chat, targets, tasks, sender, reach.inbox);
          const service = chatTargets({ ...chat, rosterKey: () => secretKey(context.config.secretKey, join(context.config.data, "secret.key")), registry: catalog, targets, sender, transport, tasks, memberships: services.find(MEMBERSHIPS), audit: services.find(AUDIT_LOG), forward: () => services.find(CHAT_FORWARD_DISPATCH) });
          captureWrite = service.captureWrite;
          running.capabilities = [...running.capabilities, ...service.capabilities];
          services.provide(CHAT_TARGETS, service.port);
        } else services.provide(CHAT_TARGETS, noTargets);
      } else {
        services.provide(CHAT_PRIVATE_SEND, async () => { throw new WorkspaceError("not_configured", "Chat platform sending is unavailable."); });
        services.provide(CHAT_TARGETS, noTargets);
      }
      return running;
    },
  };
}

/** How often the keeper of delegations ends what ran out of time and asks the places of the rest, on the machines that do the workspace's own work. */
const DELEGATION_SWEEP_MS = 60_000;

/**
 * Provides `HOST_ACTS` and `AGENT_DELEGATIONS`, registers the rule with the pipeline, and has the keeper hear what
 * ends an appointment: at once on the machine where it was committed, and again by the worker's delivery, which no
 * restart loses. Answers what stops it.
 */
function keepDelegations(context: ServerContext, services: Services, own: { apps?: AppsRepository; agents: AgentAccounts; serviceAccounts: ServiceAccounts }): {
  close(): void;
  capabilities: Capability[];
  delegations?: {
    get: ReturnType<typeof agentDelegations>["port"]["get"];
    atPlace: ReturnType<typeof agentDelegations>["atPlace"];
    placeName: ReturnType<typeof agentDelegations>["placeName"];
    mayReadPlace: ReturnType<typeof agentDelegations>["mayReadPlace"];
  };
} {
  const acts = hostActs();
  services.provide(HOST_ACTS, acts);
  const store = own.apps?.delegations;
  const events = services.find(EVENTS);
  const keeper = store && agentDelegations({
    repository: store, acts, agents: own.agents, serviceAccounts: own.serviceAccounts, memberships: services.find(MEMBERSHIPS), events, configuration: services.find(CONFIGURATION),
    policy: () => services.find(DELEGATION_POLICY), requests: () => services.find(REQUESTS),
  });
  const { port, rules } = keeper ?? noDelegations(acts);
  services.provide(AGENT_DELEGATIONS, port);
  services.find(CAPABILITIES)?.registerAgentDelegations(rules);
  if (!keeper) return { close: () => {}, capabilities: [] };
  const catalog = services.find(CAPABILITIES);
  // My agents lists a person's appointments and revokes one (AGH-005, AGP-041).
  const capabilities = catalog ? delegationCapabilities({ port, repository: store!, registry: catalog, placeName: keeper.placeName }) : [];
  const stopListening = events?.listen((event) => void keeper.onEvent(event).catch(() => undefined),
    ["identity.*", "organization.member.departed", "organization.member.changed", delegationEvents.ended.type]);
  events?.subscribe({
    name: "identity.delegations", types: ["organization.member.changed", "organization.member.departed", "identity.agent.paused", "identity.serviceaccount.*", "identity.delegation.ended"],
    async handle(event) {
      await keeper.onEvent(event);
      await keeper.onEnded(event);
    },
  });
  // The browser tests read and revoke an appointment before any place's module makes one (MA1, CA1): the route exists
  // only when the server runs for the tests, and appoints the caller's own agent, in person, with empty lists.
  if (context.config.testing) {
    context.app.post("/workspace-api/testing/delegations", { preHandler: context.allow("write"), schema: { hide: true } }, async (request, reply) => {
      const principal = await context.identify(request.raw);
      if (!principal) return reply.code(401).send();
      const caller = contextFor(principal, "page");
      if (!personInPerson(caller)) throw new WorkspaceError("forbidden", "A person appoints an agent in person, signed in to the workspace: not through an app acting for them.", { detail: { resolution: "sign_in" }, retryable: false });
      const body = (request.body ?? {}) as { place?: { type: "rtc.call" | "chat.conversation"; id: string }; role?: "host" | "spaceAgent" };
      const agent = await own.agents.open(caller.workspace, { id: caller.actor.id, name: caller.actor.name }, `Agent ${caller.actor.id.slice(0, 8)}`);
      const role = body.role ?? "host";
      return reply.send(await port.appoint(caller, { place: body.place ?? { type: "rtc.call", id: "call" }, role, appointedBy: caller.actor.id, source: "consent",
        agent: { kind: "personal", id: agent.id, name: agent.name, person: agent.person }, ...startingLists(acts.of(role)) }));
    });
  }
  const sweeping = context.config.worker === "off" ? undefined : setInterval(() => void keeper.sweep().catch(() => undefined), DELEGATION_SWEEP_MS);
  sweeping?.unref();
  return {
    capabilities,
    delegations: { get: port.get, atPlace: keeper.atPlace, placeName: keeper.placeName, mayReadPlace: keeper.mayReadPlace },
    close: () => { stopListening?.(); if (sweeping) clearInterval(sweeping); },
  };
}

export const identity = accountModule();

// Copilot consumes Identity. Start the platform's consumers after any optional run provider.
const platformWork: ServerModule = {
  manifest: {
    id: "identityplatformwork", version: "0.1.0", platform: 1, essential: true, requires: [IDENTITY],
    optional: [CHAT_PLATFORM_REPOSITORY, CHAT_PLATFORMS, CHAT_PRIVATE_SEND, ACCOUNTS_REPOSITORY, EVENTS, TASKS, CAPABILITIES, TIME,
      ...platformGrantServices, ...platformAgentRunServices, ...platformScheduleServices],
  },
  async start(context, services) {
    const running: RunningModule = {};
    await registerPlatformGrants(context, services, running);
    await registerPlatformAgentRuns(context, services, running);
    await registerPlatformSchedules(context, services, running);
    return running;
  },
};

/**
 * My agents where the workspace has no accounts (AGP-040: "in a deployment of one person"). The accounts module is
 * not loaded there, so nothing signs in and no app holds a grant; the one person still has an agent of their own
 * when a module runs one, and reads and undoes what it did. The server entry loads this in its place.
 */
export const localAgents: ServerModule = {
  manifest: { id: "identity", version: "0.1.0", platform: 1, essential: true, optional: [CAPABILITIES, MEMBERSHIPS, EVENTS, AUDIT_LOG, TASKS, INSIDE_AGENT_FEED], provides: [AGENT_DELEGATIONS, HOST_ACTS], events: myAgentEvents },
  start(_context, services) {
    const catalog = services.find(CAPABILITIES);
    // No account is kept of an agent here, so none is appointed anywhere; what only an appointed agent does is still refused.
    const acts = hostActs();
    const none = noDelegations(acts);
    services.provide(HOST_ACTS, acts);
    services.provide(AGENT_DELEGATIONS, none.port);
    catalog?.registerAgentDelegations(none.rules);
    if (!catalog) return {};
    return { capabilities: myAgents({
      registry: catalog, audit: services.find(AUDIT_LOG), memberships: services.find(MEMBERSHIPS) ?? everyoneInFirst, tasks: services.find(TASKS), events: services.find(EVENTS),
      // No account is kept of anyone here: no agent's, to pause, and no service's.
      agents: { forPerson: async () => undefined, pause: async () => undefined }, serviceAccounts: { of: async () => undefined, people: async () => [] },
      feed: () => services.find(INSIDE_AGENT_FEED),
    }).capabilities };
  },
};

export function accountModules(installation?: InstallationSessions): ServerModule[] {
  return [installation ? accountModule(installation) : identity, chatPlatformNotices, platformWork];
}

/** Where nothing connects to chat platforms: no outside place is offered, and nothing fails for it. */
const noTargets: ChatTargets = { mine: async () => [], conversations: async () => [], people: async () => [], get: async () => [], send: async () => [] };

/** Where no browser can be kept: none stands, so protected content reaches nobody. */
const noBrowsers: BrowserKeys = {
  standing: async () => undefined, list: async () => [], decide: async () => undefined, revoke: async () => undefined, forget: async () => {},
};

/** An installation may supply its own console sign-in route while sharing standard sessions and OAuth. */
export interface InstallationSessions {
  origin: string;
  cookie: string;
  sessionId(token: string): string;
}

/** Everyone in the first organization, for a server started without the organization module. */
const everyoneInFirst: Memberships = {
  of: async () => [{ id: DEFAULT_WORKSPACE, name: "My organization", role: "member" }],
  admit: async () => {},
  invitations: async () => [],
  answer: async () => undefined,
  local: async () => ({ id: DEFAULT_WORKSPACE, name: "My organization", role: "owner" }),
  groupsOf: async () => [],
  people: async (_workspace, userIds) => userIds.map((id) => ({ id, name: id === LOCAL_USER ? "Local user" : id })),
};

/**
 * The identity of a workspace with accounts, and its sign-in routes. It throws, with words for the person who
 * started the server, when the settings do not add up to a way of signing in.
 */
export function accounts(config: Config, repository: AccountsRepository, memberships: Memberships = everyoneInFirst,
  extra: { catalog?: CapabilityRegistry; apps?: AppsRepository; configuration?: ConfigurationService; events?: Events; audit?: AuditRepository; installation?: InstallationSessions; adminPrivileges?: AdminPrivilegeService; secrets?: SecretStore; mail?: OutboundMail; readTask?: ReadMentionTask; mentionable?: () => Mentionable | undefined; authorization?: () => Authorization | undefined; scimDirectory?: () => ScimDirectory | undefined } = {}):
  { identity: Identity; sessionCookie: string; taskCredentials: TaskCredentials; authenticateTask: AuthenticateTaskBearer; serviceAccounts: ServiceAccounts; provisioning: ReturnType<typeof createAccountProvisioning>; browsers?: BrowserKeys; serve(context: ServerContext): RunningModule } {
  const installation = extra.installation;
  if (!installation && !WITH_ACCOUNTS.includes(config.auth)) {
    throw new SettingError(planned.includes(config.auth)
      ? `WORKSPACE_AUTH=${config.auth}: signing in with ${config.auth} is planned and not built yet. Use "local", "accounts" or "oidc".`
      : `WORKSPACE_AUTH=${config.auth} is not a way of signing in. Use "local", "accounts" or "oidc".`);
  }
  if (!installation && (!config.url || !URL.canParse(config.url))) {
    throw new SettingError(`WORKSPACE_AUTH=${config.auth} needs WORKSPACE_URL, the address people open the workspace at, such as http://localhost:5173.`);
  }
  const { issuer, clientId, clientSecret, name, domains } = config.oidc;
  // Accounts of the workspace's own (K7) may run beside a company's provider, which is then offered when it is set.
  const own = !installation && config.auth === "accounts";
  const provided = Boolean(issuer || clientId);
  if (!installation && (!own || provided) && (!issuer || !URL.canParse(issuer) || !clientId)) {
    throw new SettingError(`WORKSPACE_AUTH=${config.auth} needs WORKSPACE_OIDC_ISSUER, the provider's address, and WORKSPACE_OIDC_CLIENT_ID, the id it gave this workspace${own ? ", or neither of them" : ""}.`);
  }
  if (own && !extra.apps) throw new SettingError("WORKSPACE_AUTH=accounts needs the store of apps, where attempts to sign in are counted.");
  const page = new URL(installation?.origin ?? config.url!);
  const providers: SignInProvider[] = installation || (own && !provided) ? [] : [oidcProvider({ issuer: issuer!, clientId: clientId!, clientSecret, name })];

  // Over HTTPS the names carry `__Host-`: the browser then takes such a cookie only from this very host, so a
  // neighboring site cannot plant one.
  const secure = page.protocol === "https:";
  const sessionCookie = installation?.cookie ?? (secure ? "__Host-ow_session" : "ow_session");
  const sessionId = installation?.sessionId ?? hash;
  const attemptCookie = secure ? "__Host-ow_sign_in" : "ow_sign_in";

  /**
   * A browser names the page a request comes from when that matters. A session is the person's only for
   * requests their own workspace page makes: a page elsewhere that reaches for it is nobody.
   */
  const foreign = (request: IncomingMessage) => Boolean(request.headers.origin && request.headers.origin !== page.origin);
  /** The page, at the address a person was on, or with the reason signing in did not work. */
  function pageAt(returnTo: string, error?: SignInError) {
    const address = new URL(page);
    if (error) address.searchParams.set(SIGN_IN_ERROR, error);
    address.hash = returnTo;
    return address.href;
  }
  // Only an address inside the page is taken, so signing in cannot be made to end on another site.
  // An app's request comes back with its parameters, after a `?`.
  const inside = (value: unknown) => typeof value === "string" && value.length < 2048 && /^#\/[\w\-./~%]*(\?[\w\-.~%=&+]*)?$/.test(value) ? value : "";

  /** Lets a person in: finds their account or opens one. */
  async function admit(who: ExternalIdentity, now: number): Promise<User> {
    if (domains.length) {
      const domain = who.emailVerified ? who.email?.split("@").pop()?.toLowerCase() : undefined;
      if (!domain || !domains.includes(domain)) throw new Refused("not-allowed");
    }
    // An account of the workspace's own with the address the provider verified becomes this person, where an
    // organization of theirs confirmed that rule (ACC-007). Otherwise an address binds nothing (ID-04).
    const binding = selfKept && !(await repository.userOf(who.issuer, who.subject)) ? await selfKept.bindable(who) : undefined;
    return repository.atomically(async (store) => {
      const known = await store.userOf(who.issuer, who.subject);
      // The first account takes over the local person's id, and with it the files of the workspace as it
      // was before it had accounts.
      // With accounts of the workspace's own the local person is the set-up link's holder once a link was printed (FR1):
      // a person of the provider never becomes that account.
      const id = known?.id ?? binding?.userId ?? (await store.countSignedIn() || (selfKept && await store.hasUser(LOCAL_USER)) ? randomUUID() : LOCAL_USER);
      const user: User = { id, name: who.name, email: who.email, picture: who.picture };
      await store.putUser(user, now, who.emailVerified);
      if (!known) await store.link(who.issuer, who.subject, id);
      // An administrator named by address becomes this person once they sign in with it, verified.
      if (who.emailVerified && who.email) await store.claimAdministrator(who.email, id);
      return user;
    }).then(async (user) => {
      if (binding?.userId === user.id) await selfKept!.bound(user, who.issuer, binding.organizations);
      // Which organizations they belong to is looked up once they are known (ID-03): invitations to their verified
      // address, their domain, the organizations open to everyone.
      await memberships.admit({ user, emailVerified: who.emailVerified, administrator: await repository.isAdministrator(user.id) }, now);
      return user;
    });
  }

  const lifetimes = sessionLifetimes(extra.configuration);
  const transport = createTransportPolicy(extra.configuration, config.trustedProxies ?? []);
  const requireEncrypted = async (workspace: string, request: TransportRequest | undefined) => {
    if (installation) return;
    await transport.check(workspace, request);
  };
  const requireEncryptedForUser = async (userId: string, request: IncomingMessage | undefined) => {
    if (installation || !request) return;
    const workspace = chosen(await memberships.of(userId), undefined)?.id;
    if (workspace) await transport.check(workspace, request);
  };
  /**
   * Whether a session has outlived the maximum of the organization it works in (ENT-011, ADP-001), or that cannot be
   * told now. An installation console's session is the machine's own and is not an organization's to bound.
   */
  async function outlived(holder: SessionHolder, now: number, workspace: string | undefined) {
    if (installation || holder.signedInAt === undefined) return false;
    // An administrator's sign-out of this person from the organization ends every session of theirs that began at or
    // before it, once it works there (ADP-003). Where that cannot be read, nobody is let in on the session.
    let signedOutAt: number | undefined;
    try {
      if (workspace && workspace === holder.webAccess?.workspace) signedOutAt = holder.webAccess.signedOutAt;
      else if (workspace) signedOutAt = await repository.signedOutAt(workspace, holder.user.id);
    } catch {
      return "unknown" as const;
    }
    return lifetimes.web(holder.signedInAt, workspace, now, signedOutAt);
  }

  const requirements = signInRequirements(extra.configuration);
  /**
   * What a session still owes before it counts (ADP-010, ADP-011): the second step or the security key the
   * organization it works in requires of this person, where the session did not present one. Only an account of the
   * workspace's own is asked; the set-up link's session makes the administrator first.
   */
  async function owedBy(holder: SessionHolder, now: number, organization?: string, active?: WorkspaceSummary[]): Promise<OwedAnswer> {
    if (installation || !own || holder.method === "provider" || holder.method === "setup") return undefined;
    const accountSince = await repository.ownAccountSince(holder.user.id);
    if (accountSince === undefined) return undefined;
    const organizations = active ?? await memberships.of(holder.user.id);
    // The organization the session works in, or the one an app is approved for from it (B1 of #1055's review).
    const workspaceId = organization ?? chosen(organizations, holder.workspace)?.id;
    if (!workspaceId) return undefined;
    // The organization's sign-in requirements first; then, for a session that gave the password, its policy (ADP-020).
    return await requirements.owed(holder, { organization: workspaceId, user: holder.user.id, accountSince }, now)
      ?? await selfKept?.passwordOwed(holder, organizations.map((entry) => entry.id), now);
  }
  /** The person a request's session is, with the organization it works in, once the session owes nothing. */
  async function holderOf(request: IncomingMessage | undefined): Promise<(SessionHolder & { token: string }) | undefined> {
    const found = await sessionOf(request);
    return found && !found.owed ? found.holder : undefined;
  }
  /** A request's session, with what it still owes: for the steps that enroll what is owed, and for telling the page. */
  async function sessionOf(request: IncomingMessage | undefined) {
    const session = await liveSession(request);
    if (!session) return undefined;
    const owed = await owedBy(session.holder, Date.now(), undefined, session.active);
    return { ...session, owed };
  }
  /** The session a request's cookie names, unless it ended or outlived its organization's longest. */
  async function liveSession(request: IncomingMessage | undefined) {
    if (!request || foreign(request)) return undefined;
    const token = readCookie(request.headers.cookie, sessionCookie);
    const now = Date.now();
    let holder = token ? await repository.session(sessionId(token), now, !installation) : undefined;
    // Select the same organization for expiry, sign-in requirements and this request's principal.
    // Installation admission below can change membership, so it always reads again after admission.
    const active = holder && !installation ? await memberships.of(holder.user.id) : undefined;
    const over = holder ? await outlived(holder, now, active && chosen(active, holder.workspace)?.id) : false;
    if (holder && token && over) {
      // Signing in again is asked for: the session ends, and the page finds nobody signed in. Where the organization's
      // longest could not be read the session is kept and nobody is let in on it for this call (ADP-001).
      if (over === true) await repository.removeSession(sessionId(token));
      holder = undefined;
    }
    // When it was last used, for the administrator who decides which session to end; written a few times an hour at most.
    if (holder && token && now - (holder.seenAt ?? 0) > SEEN_EVERY) await repository.touchSession(sessionId(token), now).catch(() => undefined);
    if (installation && holder && !(await memberships.of(holder.user.id)).length) {
      await memberships.admit({ user: holder.user, emailVerified: false, administrator: await repository.isAdministrator(holder.user.id) }, Date.now());
    }
    if (!holder || !token) return undefined;
    const { webAccess, ...session } = holder;
    return { holder: { ...session, token }, active, administrator: webAccess?.administrator };
  }
  async function principalOf(holder: SessionHolder, active?: WorkspaceSummary[], administrator?: boolean) {
    const { user } = holder;
    const workspaces = active ?? await memberships.of(user.id);
    // The deployment's administrators administer it as well (ENV-05).
    const principal: Principal = {
      user, kind: "person", scopes: (administrator ?? await repository.isAdministrator(user.id)) ? ["read", "write", "admin"] : ["read", "write"],
    };
    const workspace = chosen(workspaces, holder.workspace);
    return { principal: workspace ? { ...principal, workspace } : principal, workspaces };
  }

  // Apps and programs sign in with tokens the workspace gives them (apps.ts); a request that carries one is the app's.
  /**
   * The person a request's session is, for every route but the set-up's own: a session the set-up link started is
   * no one there until the administrator can sign in, so it approves no app and keeps no browser (FR1).
   */
  async function personOf(request: IncomingMessage | undefined) {
    const holder = await holderOf(request);
    return holder && await selfKept?.setupSession(holder) ? undefined : holder;
  }
  const apps = extra.apps && appsServer({
    page, catalog: extra.catalog, repository: extra.apps, accounts: repository, memberships, configuration: extra.configuration, events: extra.events, audit: extra.audit, holderOf: personOf,
    // What the session owes the organization an app would be approved for, which need not be the one it works in.
    owes: async (holder, organization) => Boolean(await owedBy(holder, Date.now(), organization)),
    // At a refresh, the strongest way in the account has stands for the sign-in nobody is at hand to give.
    async accountOwes(user, organization) {
      if (installation || !own) return false;
      const accountSince = await repository.ownAccountSince(user);
      if (accountSince === undefined) return false;
      const [passkeys, second] = await Promise.all([repository.passkeys(user), repository.secondStep(user)]);
      const method = passkeys.some(isSecurityKey) ? "key" : second?.confirmedAt !== undefined || passkeys.length ? "code" : "password";
      return Boolean(await requirements.owed({ method }, { organization, user, accountSince }, Date.now()));
    },
    secrets: extra.secrets, readTask: extra.readTask, mentionable: extra.mentionable, authorization: extra.authorization,
    taskKey: () => secretKey(config.secretKey, join(config.data, "secret.key")),
    // A tool signing the person out ends this browser's session, as signing out on the page does (K8).
    async endSession(request) {
      const token = readCookie(request.headers.cookie, sessionCookie);
      if (token) await repository.removeSession(sessionId(token));
      return cookie(sessionCookie, "", { seconds: 0, secure });
    },
    requireEncrypted,
    trustedProxies: config.trustedProxies ?? [],
  });
  /**
   * Ends every session of a person and every token their apps hold, as the provider's back-channel logout asks, and
   * records it in each of their organizations' audit logs. Their grants stand: once they may sign in again, an app
   * asks for a token again without asking them to allow it again.
   */
  async function endEverything(user: User, requestId: string, now: number) {
    await repository.removeSessionsOf(user.id);
    for (const { grant } of await extra.apps?.grantsOf(user.id) ?? []) await extra.apps!.revokeTokensOf(grant.id, now);
    for (const workspace of await memberships.of(user.id).catch(() => [])) {
      await extra.audit?.add({
        id: randomUUID(), workspace: workspace.id, at: now, actor: { id: user.id, name: user.name, kind: "person" }, channel: "http",
        capability: SESSION_ENDED_AUDIT, outcome: "done", requestId, operation: { service: "identity", onBehalfOf: user.id },
      }).catch(() => undefined);
    }
  }

  /** The browser a request names itself as, shortened: what an administrator tells one device's session from another by. */
  const browserOf = (request: IncomingMessage | undefined) => {
    const agent = request?.headers["user-agent"];
    return typeof agent === "string" && agent.trim() ? agent.trim().slice(0, 300) : undefined;
  };
  /** Starts a session for someone who signed in: answers its cookie and the id it is kept under. */
  async function startSession(userId: string, now: number, lifetime = SESSION_LIFE, store = repository, request?: IncomingMessage, method?: SignInWay) {
    const token = randomBytes(32).toString("base64url");
    await store.putSession(sessionId(token), userId, now, now + lifetime, browserOf(request), method);
    return { cookie: cookie(sessionCookie, token, { seconds: lifetime / 1000, secure }), id: sessionId(token) };
  }
  // Accounts of the workspace's own (K7): passkeys, passwords with a second step, links, recovery (own-accounts.ts).
  const selfKept = own ? ownAccounts({
    page, repository, apps: extra.apps!, memberships, configuration: extra.configuration, secrets: extra.secrets, mail: extra.mail, events: extra.events, audit: extra.audit,
    providerName: providers[0]?.name, catalog: extra.catalog, issuesSetupLinks: config.worker !== "only" && config.roles.includes("api"), holderOf, sessionOf, principalOf, startSession, sessionId,
    setSessionWorkspace: (id, workspace) => repository.setSessionWorkspace(id, workspace),
    requireEncrypted, requireEncryptedForUser,
  }) : undefined;

  // Which callers are service accounts, for the modules that ask (K6). Without the store of apps there are none.
  const serviceAccounts: ServiceAccounts = apps?.services.port ?? { of: async () => undefined, people: async () => [] };

  // Approved browsers (EN2, decision 0044): keys, WebAuthn, proofs and revoking from another browser (browsers.ts).
  const browserSide = repository.browsers && !installation ? browsersServer({
    page, repository, browsers: repository.browsers, memberships, holderOf: personOf, events: extra.events, audit: extra.audit, configuration: extra.configuration,
    requireEncrypted,
  }) : undefined;

  // Organization-managed external SSO providers (BP18, ADP-060): OIDC and SAML 2.0 SP per organization.
  const orgSso = repository.sso && !installation ? orgSsoService({
    page, secure, accounts: repository, sso: repository.sso, memberships, configuration: extra.configuration,
    secrets: extra.secrets, events: extra.events, audit: extra.audit, startSession, requireEncrypted,
    onBound: selfKept ? (user, issuer, organizations) => selfKept.bound(user, issuer, organizations) : undefined,
  }) : undefined;

  // Inbound SCIM 2.0 provisioning & account provisioning helper (BP31).
  const provisioning = createAccountProvisioning({ accounts: repository, apps: extra.apps, memberships, ownAccountsEnabled: own });
  const scim = repository.scim && !installation ? scimService({
    page, scim: repository.scim, accounts: repository, provisioning,
    directory: extra.scimDirectory ?? (() => undefined),
    events: extra.events, audit: extra.audit, requireEncrypted,
  }) : undefined;

  // Self-service profile, raster avatar, personal onboarding, and bulk one-time activation codes.
  const profileOnboarding = !installation ? profileAndOnboardingService({
    repository, memberships, configuration: extra.configuration, events: extra.events,
  }) : undefined;
  const activations = !installation ? activationService({
    page, repository, memberships, mail: extra.mail, events: extra.events,
  }) : undefined;

  const methods = () => installation ? [{ id: "installation", kind: "local" as const, name: "Sign in on this machine", start: routes.installationSignIn }] : [
    // The workspace's own accounts have no address to go to: the page shows their steps itself.
    ...(own ? [{ id: OWN_ACCOUNTS, kind: "password" as const, name: "Open Workspace account" }] : []),
    ...providers.map(({ id, kind, name }) => ({ id, kind, name, start: routes.signIn(id) })),
  ];
  const identity: Identity = {
    isDeploymentAdministrator: id => repository.isAdministrator(id),
    async identify(request) {
      const observed = transport.of(request);
      if (request?.headers.authorization) {
        const principal = await apps?.identify(request) ?? undefined;
        if (!principal) return undefined;
        if (principal.workspace) await requireEncrypted(principal.workspace.id, request);
        return Object.assign(principal, { [principalTransport]: observed });
      }
      const found = await sessionOf(request);
      if (!found || found.owed) return undefined;
      const { holder } = found;
      const { principal } = await principalOf(holder, found.active, found.administrator);
      // A set-up session makes the administrator and nothing else: the pipeline and every route hold it to that (FR1).
      if (await selfKept?.setupSession(holder)) return Object.assign(principal, { [principalSetup]: { workspace: principal.workspace?.id ?? DEFAULT_WORKSPACE, sessionId: sessionId(holder.token) }, [principalTransport]: observed });
      if (principal.workspace) await requireEncrypted(principal.workspace.id, request);
      // A session's request may carry a proof by one of its person's browser keys; a program's never does.
      const browser = request && browserSide ? await browserSide.browserOf(request, holder.user.id) : undefined;
      const tagged = browser ? { ...principal, [principalBrowser]: browser } : principal;
      return Object.assign(tagged, { [principalTransport]: observed });
    },
    methods,
    async session(request): Promise<Session> {
      const found = await sessionOf(request);
      // Signed in, and the organization requires more: enforce encrypted transport before leaking owed-step state.
      if (found?.owed) {
        const { principal } = await principalOf(found.holder, found.active, found.administrator);
        if (principal.workspace) await requireEncrypted(principal.workspace.id, request);
        const owed = found.owed === "unknown" ? undefined : await selfKept?.owedView(found.holder, found.owed);
        return { principal: null, methods: methods(), ...(owed ? { owed } : {}) };
      }
      const holder = found?.holder;
      if (!holder) return { principal: null, methods: methods() };
      const { principal, workspaces } = await principalOf(holder, found.active, found.administrator);
      if (principal.workspace) await requireEncrypted(principal.workspace.id, request);
      return { principal, methods: methods(), workspaces, invitations: await memberships.invitations(holder, Date.now()) };
    },
    ...(apps ? { delegation: (grant: string, user: User, trust?: string, since?: number) => apps.delegation(grant, user, trust, since) } : {}),
  };

  const signIn = {
    serve(serverContext: ServerContext): RunningModule {
      const { app, config: serving } = serverContext;
      // For the browser tests alone: a sign-in made hours old without waiting (session-control-fixture.ts).
      if (serving.testing && !installation) serveSessionControlFixture(app, { repository, apps: extra.apps, holderOf, sessionId });
      const method = { type: "object", properties: { method: { type: "string" } }, required: ["method"] } as const;
      const provider = (id: string) => providers.find((entry) => entry.id === id);

      app.get<{ Params: { method: string }; Querystring: { return?: string } }>(routes.signIn(":method"), {
        schema: {
          summary: "Start signing in",
          description: "Sends the browser to the provider. `return` is the page address to end on, as `#/…`.",
          tags: ["identity"], params: method, querystring: { type: "object", properties: { return: { type: "string" } } },
        },
      }, async (request, reply) => {
        const way = provider(request.params.method);
        if (!way) return reply.code(404).send({ message: "There is no such way of signing in." });
        const returnTo = inside(request.query.return);
        reply.header("Cache-Control", "no-store");
        try {
          const now = Date.now();
          const { url, state, memo } = await way.begin(page.origin + routes.signInReturn(way.id));
          await repository.sweep(now, now - ATTEMPT_LIFE);
          await repository.putAttempt({ state, method: way.id, memo, returnTo, createdAt: now });
          // The cookie ties the attempt to this browser: an answer that arrives in another one is not taken.
          return reply.header("Set-Cookie", cookie(attemptCookie, state, { seconds: ATTEMPT_LIFE / 1000, secure })).redirect(url);
        } catch (error) {
          console.warn(`Signing in with ${way.id} could not start: ${error instanceof Error ? error.message : String(error)}`);
          return reply.redirect(pageAt(returnTo, "failed"));
        }
      });

      app.get<{ Params: { method: string } }>(routes.signInReturn(":method"), {
        schema: { summary: "Finish signing in", description: "Where the provider sends the browser back to. Answers with a redirect to the page.", tags: ["identity"], params: method },
      }, async (request, reply) => {
        const way = provider(request.params.method);
        if (!way) return reply.code(404).send({ message: "There is no such way of signing in." });
        const now = Date.now();
        // The address as the provider was given it, whatever stands between the browser and this server.
        const answer = new URL(request.url, page.origin);
        const state = readCookie(request.headers.cookie, attemptCookie);
        const attempt = state && answer.searchParams.get("state") === state ? await repository.takeAttempt(state) : undefined;
        const forget = cookie(attemptCookie, "", { seconds: 0, secure });
        reply.header("Cache-Control", "no-store");
        if (!state || !attempt || attempt.method !== way.id || now - attempt.createdAt > ATTEMPT_LIFE) {
          return reply.header("Set-Cookie", forget).redirect(pageAt("", "failed"));
        }
        try {
          if (answer.searchParams.get("error") === "access_denied") throw new Refused("denied");
          const user = await admit(await way.complete(answer, state, attempt.memo), now);
          await requireEncryptedForUser(user.id, request.raw);
          const token = randomBytes(32).toString("base64url");
          await repository.putSession(hash(token), user.id, now, now + SESSION_LIFE, browserOf(request.raw), "provider");
          return reply.header("Set-Cookie", [forget, cookie(sessionCookie, token, { seconds: SESSION_LIFE / 1000, secure })])
            .redirect(pageAt(attempt.returnTo));
        } catch (error) {
          if (isWorkspaceError(error)) return reply.header("Set-Cookie", forget).code(error.code === "unavailable" ? 503 : 403).send(error.toBody());
          if (!(error instanceof Refused)) console.warn(`Signing in with ${way.id} failed: ${error instanceof Error ? error.message : String(error)}`);
          return reply.header("Set-Cookie", forget).redirect(pageAt(attempt.returnTo, error instanceof Refused ? error.reason : "failed"));
        }
      });

      app.put<{ Body: { workspace: string } }>(routes.sessionWorkspace, {
        schema: {
          summary: "Work in another organization", description: "Chooses, among the caller's organizations, the one their session works in from now on.",
          tags: ["identity"], body: { type: "object", required: ["workspace"], properties: { workspace: { type: "string" } } },
        },
      }, async (request, reply) => {
        const holder = await holderOf(request.raw);
        if (!holder) return reply.code(401).send({ message: "Sign in to use the workspace." });
        const workspace = (await memberships.of(holder.user.id)).find((entry) => entry.id === request.body.workspace);
        if (!workspace) return reply.code(403).send({ message: "You are not an active member of that organization." });
        // An administrator of that organization signed this person out after this session began: it does not come over,
        // and stays where it works (ADP-003).
        const out = await repository.signedOutAt(workspace.id, holder.user.id).catch(() => Number.POSITIVE_INFINITY);
        if (out !== undefined && (holder.signedInAt ?? 0) <= out) {
          return reply.code(403).send({ message: `An administrator of ${workspace.name} signed you out of it. Sign in again to work there.` });
        }
        try {
          await requireEncrypted(workspace.id, request.raw);
        } catch (error) {
          if (isWorkspaceError(error)) return reply.code(error.code === "unavailable" ? 503 : 403).send(error.toBody());
          throw error;
        }
        await repository.setSessionWorkspace(sessionId(holder.token), workspace.id);
        return reply.send(workspace);
      });

      const answer = (accept: boolean) => async (request: { raw: IncomingMessage; params: { id: string } }, reply: import("fastify").FastifyReply) => {
        const holder = await holderOf(request.raw);
        if (!holder) return reply.code(401).send({ message: "Sign in to use the workspace." });
        try {
          const { principal } = await principalOf(holder);
          if (principal.workspace) await requireEncrypted(principal.workspace.id, request.raw);
          if (accept) {
            const target = (await memberships.invitations(holder, Date.now())).find((entry) => entry.id === request.params.id);
            if (target) await requireEncrypted(target.workspace, request.raw);
          }
          const accepted = await memberships.answer(holder, request.params.id, accept, Date.now());
          // Someone who accepts goes to work in the organization they joined.
          if (!accepted) return reply.send({ workspace: null });
          const { invitationDestination, ...joined } = accepted;
          await repository.setSessionWorkspace(sessionId(holder.token), joined.id);
          if (!invitationDestination) return reply.send({ workspace: joined });
          // The invitation is consumed. An unavailable destination must never turn this successful join into a failed one.
          try {
            const principal = await identity.identify(request.raw);
            if (principal?.kind === "person" && !principal.via && principal.user.id === holder.user.id && principal.workspace?.id === joined.id) {
              const destination = await memberships.arrival?.(contextFor(principal, "page"));
              if (destination?.type === invitationDestination.type && destination.id === invitationDestination.id) return reply.send({ workspace: joined, destination });
            }
          } catch {
            app.log.warn("Could not resolve the new member's invitation destination.");
          }
          return reply.send({ workspace: joined });
        } catch (error) {
          if (isWorkspaceError(error)) return reply.code(error.code === "not_found" ? 404 : error.code === "unavailable" ? 503 : 403).send(error.toBody());
          throw error;
        }
      };
      const invitation = { type: "object", properties: { id: { type: "string" } }, required: ["id"] } as const;
      app.post<{ Params: { id: string } }>(routes.invitation(":id"), {
        schema: { summary: "Accept an invitation", description: "Joins the organization an invitation to the caller's verified address is from.", tags: ["identity"], params: invitation },
      }, answer(true));
      app.delete<{ Params: { id: string } }>(routes.invitation(":id"), {
        schema: { summary: "Decline an invitation", tags: ["identity"], params: invitation },
      }, answer(false));

      app.post(routes.signOut, { schema: { summary: "Sign out", description: "Ends the caller's session.", tags: ["identity"] } }, async (request, reply) => {
        if (foreign(request.raw)) return reply.code(403).send({ message: "Only the workspace's own page can sign someone out." });
        const token = readCookie(request.headers.cookie, sessionCookie);
        if (token) await repository.removeSession(sessionId(token));
        return reply.header("Set-Cookie", cookie(sessionCookie, "", { seconds: 0, secure })).code(204).send();
      });

      // OpenID Connect Back-Channel Logout 1.0 (ENT-011, EAT-10): the company's provider signs a person out of the
      // workspace, server to server, when they sign out there or are disabled. Every session of theirs ends, and every
      // token their apps hold, so that someone the company let go reaches nothing within the minute.
      const seen = seenTokens();
      for (const way of providers) {
        const logout = way.logout;
        if (!logout) continue;
        void app.register(async (scope) => {
          scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
            done(null, Object.fromEntries(new URLSearchParams(body as string)));
          });
          scope.post<{ Body: { logout_token?: string } }>(backChannelLogout(way.id), {
            schema: {
              summary: "Back-channel logout", tags: ["identity"],
              description: "Where the company's OpenID Connect provider posts a logout token (OpenID Connect Back-Channel Logout 1.0). The person it names is signed out of every session, and their apps' tokens end. Answers 200 when the token was taken, 400 when it was not.",
            },
          }, async (request, reply) => {
            reply.header("Cache-Control", "no-store");
            const now = Date.now();
            const token = typeof request.body?.logout_token === "string" ? request.body.logout_token : "";
            try {
              const claims = await checkLogoutToken(token, { issuer: await logout.issuer(), audience: logout.audience, now, keys: logout.keys, seen });
              // Sessions are kept by account and not by the provider's session id: a person the provider signs out is
              // signed out here everywhere, as section 2.7 asks when the token names a subject.
              if (!claims.subject) throw new LogoutTokenError("This workspace signs people out by subject; the logout token names none.");
              const user = await repository.userOf(claims.issuer, claims.subject);
              if (user) await endEverything(user, request.id, now);
              return reply.code(200).send();
            } catch (error) {
              if (!(error instanceof LogoutTokenError)) {
                console.warn(`A back-channel logout could not be checked: ${error instanceof Error ? error.message : String(error)}`);
                return reply.code(400).send({ error: "invalid_request", error_description: "The logout token could not be checked now." });
              }
              return reply.code(400).send({ error: "invalid_request", error_description: error.message });
            }
          });
        });
      }

      apps?.serve(app);
      selfKept?.serve(app);
      browserSide?.serve(app);
      orgSso?.serve(app);
      scim?.serve(app);
      profileOnboarding?.serve(serverContext);
      return {
        capabilities: [
          ...extra.apps ? [...grantCapabilities(extra.apps, extra.events), ...appCapabilities(extra.apps, extra.events, extra.catalog, extra.audit), ...trustCapabilities(extra.apps, memberships, () => extra.configuration, extra.events), ...apps?.services.capabilities ?? [], ...apps?.sso.capabilities ?? [], ...selfKept?.capabilities ?? []] : [],
          ...browserSide?.capabilities ?? [],
          ...orgSso?.capabilities ?? [],
          ...scim?.capabilities ?? [],
          ...profileOnboarding?.capabilities ?? [],
          ...activations?.capabilities ?? [],
          // Where a member is signed in, and an administrator's sign-out (ADP-003). An installation console has no members.
          ...installation ? [] : [...sessionControl({ repository, apps: extra.apps, memberships, configuration: extra.configuration, events: extra.events, adminPrivileges: extra.adminPrivileges }), ...transportCapabilityList(transport)],
        ],
        notes: async () => {
          if (installation) return [];
          // While nobody administers the deployment, the set-up pages open from a link only this machine is told (FR1).
          const link = await selfKept?.installLink();
          // A database N0's installation console set up has its local administrator, who has no account here.
          const fromConsole = (await repository.administrators()).some((entry) => entry.email === INSTALLATION_ADMINISTRATOR);
          return [
          ...(fromConsole ? ["This workspace was set up with the installation console and has no accounts of its own. Start it as it was: WORKSPACE_AUTH=local ows start --login-link."] : []),
          ...(link ? [`Set up the workspace: ${link}`, "The link works once, within 24 hours. Starting the server again prints a new one until the administrator can sign in."]
            : own && !(await repository.administrators()).length ? ["People sign in with accounts of the workspace's own, made from invitation links. Name the first administrator with `pnpm admin:first <address>` on this machine: it prints the link that makes their account."] : []),
          ...(providers.length ? [`People sign in with ${providers.map((entry) => entry.name).join(", ")}. The provider must allow the redirect address ${page.origin}${routes.signInReturn(providers[0].id)}`] : []),
          ...(providers.some((entry) => entry.logout) ? [`To sign people out when they are disabled at the provider, give it the back-channel logout address ${page.origin}${backChannelLogout(providers[0].id)}`] : []),
          ];
        },
      };
    },
  };
  const taskCredentials = apps?.taskCredentials ?? {
    async end() {}, async grantItems() { return []; }, async consentUrl() { return undefined; },
    async reference() { throw new SettingError("Task credentials require the store of apps."); },
  };
  return { identity, sessionCookie, serviceAccounts, provisioning, taskCredentials, authenticateTask: apps?.authenticateTask ?? (async () => undefined),
    ...(browserSide ? { browsers: browserSide.keys } : {}), serve: signIn.serve };
}
