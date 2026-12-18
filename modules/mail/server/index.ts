import { join } from "node:path";
import { signatureChanged } from "@open-workspace/mail-contracts/signature";
import { vacationChanged } from "@open-workspace/mail-contracts/vacation";
import { isSelfHostedProvider, MAILBOX_RESOURCE, MAIL_ASSISTANT_USE, MAIL_WRITING_USE, mailEvents } from "@open-workspace/mail-contracts";
import { translateSettings } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { CAPABILITIES, contextFor } from "@open-workspace/server-core/capabilities";
import { SECRETS, sealer, secretKey } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { FLOW_TASK_REVIEWERS, ORGANIZATION_SENDERS, SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { ADDRESS_BOOK, ADDRESS_BOOK_DIRECTORY } from "@open-workspace/server-core/address-book";
import { ACCOUNT_ADDRESSES, MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { TRUSTED_DOMAINS } from "@open-workspace/server-core/trusted-domains";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { INBOX_FORWARD } from "@open-workspace/server-core/inbox-forward";
import { LOCAL_MAILBOXES, OUTBOUND_MAIL } from "@open-workspace/server-core/outbound-mail";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { STORAGE_QUOTA_PORT } from "@open-workspace/server-core/storage-quota";
import { TIME } from "@open-workspace/server-core/time";
import { OUTSIDE_CONNECTIONS_PORT } from "@open-workspace/server-core/outside-connections";
import settingsZhCN from "./settings.zh-CN.ts";
import { createMailAi } from "./ai.ts";
import featuresZhCN from "./features.zh-CN.ts";
import { mailKnowledge } from "./knowledge.ts";
import { createAccounts, importStatePrefix, OAUTH_CALLBACK } from "./accounts.ts";
import { welcomeNewMailboxes } from "./welcome.ts";
import { mailImportOAuthStart, mailPersonalImportPrivateSourceRoute, mailImportPrivateSourceRoute, mailImportPrivateSourceSchema, mailImportViewSchema, type PrivateImportLogin } from "@open-workspace/core/mail-import";
import { mailImports } from "./imports.ts";
import { createMailImportJobs } from "./import-jobs.ts";
import { importWorker } from "./import-worker.ts";
import { mailCapabilities } from "./capabilities.ts";
import { registerMailInternalGateway } from "./internal-gateway.ts";
import { dynamicSelfHostedOutbound } from "./outbound.ts";
import { gmailProvider } from "./providers/gmail.ts";
import { imapProvider } from "./providers/imap.ts";
import { microsoftProvider } from "./providers/microsoft.ts";
import { nativeAbilities, nativeClient, nativeProvider } from "./providers/native.ts";
import type { SelfHostedMailBackend } from "./providers/backend.ts";
import { MAIL_REPOSITORY } from "./repository.ts";
import { mailRegions } from "./residency.ts";
import { activeOrganizationSender, createMail } from "./service.ts";
import { mailSettings, mailSettingsOf } from "./settings.ts";
export { mailMessageRevision, resolveMailPartAnchor, type MailAnchorReader } from "./anchors.ts";
export { registerMailInternalGateway, type MailInternalGatewayOptions } from "./internal-gateway.ts";
export { dynamicSelfHostedOutbound, nativeOutbound } from "./outbound.ts";
export { nativeAbilities, nativeClient, nativeProvider } from "./providers/native.ts";

/*
 * Company mail (E1, E2; modules/mail/README.md): the contract and its native Apache-2.0 Rust mail engine
 * (`open-workspace-mail`, decision 0105). The service is run apart and reached over Unix domain socket, HTTP, or HTTPS
 * (decision 0016): the local test by `ows add mail --test` (apps/server/bin/mail.mjs), a company's own by the address
 * its administrators set. Without one, Mail says so and nothing else changes. E2 adds Web Mail's capabilities, people's
 * and shared mailboxes, and sends kept until their outcome is known, in Mail's own tables (MAIL_REPOSITORY). E3 adds
 * the mailboxes people connect themselves at Gmail, Microsoft 365 or by IMAP and SMTP, with their credentials sealed
 * (SECRETS), and the address Google, Microsoft and an IMAP server's sign-in service send people back to after they
 * signed in (OAUTH_CALLBACK); Gmail's delegated mailboxes through the organization's service account. E4 adds
 * each recipient's delivery, messages as .eml files, cleaned HTML with remote pictures fetched by the workspace on
 * request, and the cards of the workspace's files a message links to, as Drive answers for the reader (DOCUMENTS).
 * E2's second part adds drafts kept at the provider, labels, archive and the Trash, counts, and new mail told to an
 * open Web Mail: a mailbox is a resource the authorization service asks Mail about (AUTHORIZATION), so that the live
 * channel sends its events only to those who may read it. The organization's mail server is offered to OUTBOUND_MAIL as
 * the way the workspace's own mail may leave (invitations, notification mail, notices), where something provides it.
 */
export const mail = {
  manifest: {
    knowledge: { bindings: [{ type: "Mail", resource: "mail.message", events: ["mail.message.arrived", "mail.message.sent"] }] },
    id: "mail", version: "0.3.0", platform: PLATFORM_API, provides: [ORGANIZATION_SENDERS, INBOX_FORWARD, LOCAL_MAILBOXES],
    requires: [CONFIGURATION, MAIL_REPOSITORY], optional: [ADDRESS_BOOK, ADDRESS_BOOK_DIRECTORY, PASSAGE_SOURCES, ACCOUNT_ADDRESSES, REQUESTS, FLOW_TASK_REVIEWERS, SERVICE_ACCOUNTS, TASKS, NOTIFICATIONS, EVENTS, AUDIT_LOG, MEMBERSHIPS, ADMIN_PRIVILEGES, TRUSTED_DOMAINS, SECRETS, CAPABILITIES, DOCUMENTS, AUTHORIZATION, REGION_POLICY, OUTBOUND_MAIL, SERVER_SKILLS, LOCALIZATION, MODELS, STORAGE_QUOTA_PORT, TIME, DATA_EXPORTERS, { ...IDENTITY, lookup: "on-use" }, { ...OUTSIDE_CONNECTIONS_PORT, lookup: "on-use" }, { ...AI_DISCLOSURE_PORT, lookup: "on-use" }],
    privileges: [
      {
        id: "mail.policy.manage",
        name: "Mail policies, routing & deliverability",
        description: "Manages mail gateways, organization mail rules, deliverability checks, access/security/external policies, delivery search, and inbound mail settings.",
        acts: ["read", "set_policy", "delete", "test_connection", "create"],
        resourceKinds: ["mail.server", "mail.delivery", "mail.message", "workspace.module"],
        capabilities: ["outbound.sender.get", "outbound.message.test"],
        crossModule: true,
        settingPrefixes: ["mail."],
        departmentScopable: false,
      },
      {
        id: "mail.mailboxes.manage",
        name: "Mailboxes, aliases & shared mailboxes",
        description: "Creates mailboxes, manages aliases, shared mailboxes, account bindings, retention, and ends connected accounts.",
        acts: ["create", "edit", "delete", "disconnect", "manage_access"],
        resourceKinds: ["mail.mailbox", "mail.account", "mail.binding"],
        departmentScopable: false,
      },
      {
        id: "mail.import.manage",
        name: "Mail migration & imports",
        description: "Creates, monitors, retries, stops, and cancels organization mail import jobs and external sync sources.",
        acts: ["read", "create", "edit", "disconnect"],
        resourceKinds: ["mail.import"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "mail.mailbox", label: "Mailbox", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.account", label: "Connected mail account", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.import", label: "Mail migration import", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.server", label: "Mail server route", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.thread", label: "Mail thread", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.message", label: "Mail message", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.attachment", label: "Mail attachment", roles: [{ role: "viewer", coreRole: "viewer" }] },
      { resourceKind: "mail.draft", label: "Mail draft", roles: [{ role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.label", label: "Mailbox label", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.delivery", label: "Mail delivery record", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "mail.binding", label: "Mail identity binding", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
    models: [
      { id: MAIL_WRITING_USE, kind: "chat", sends: ["typed"], personal: true, label: "Email writing",
        description: "Proposes email wording from the writer’s instructions, refines tone or length, or proofreads the draft body they submit." },
      { id: MAIL_ASSISTANT_USE, kind: "chat", sends: ["messages", "typed"], personal: true, label: "Mail assistant",
        description: "Summarizes email threads, proposes contextual replies, answers questions about readable mail, and extracts meeting scheduling intent." },
    ],
    aiFeatures: translateFeatures([
      { id: "mail.writing", name: "Help me write in Mail", uses: [MAIL_WRITING_USE], runs: "asked",
        description: "Generate, refine (formalize, elaborate, shorten, polish), or proofread email text for review. The selected model receives only the instructions or draft body the writer submits." },
      { id: "mail.assistant", name: "Mail AI assistant", uses: [MAIL_ASSISTANT_USE], runs: "asked",
        description: "Summarize email threads, propose contextual replies, answer questions about readable mail, and suggest meeting times. The selected model receives readable messages, optional CRM context, and instructions you submit." },
    ], { "zh-CN": featuresZhCN }),
    configuration: translateSettings(mailSettings, { "zh-CN": settingsZhCN }), events: [...mailEvents, vacationChanged, signatureChanged],
    attentionKinds: [
      {
        id: "mail.import.status",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; informational status update for a mailbox import job.",
        description: "Status update for an organization or personal mail migration import.",
      },
    ],
  },
  async start(context, services, checkProviderLogin?: Parameters<typeof importWorker>[4]) {
    // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("mail", new URL("../skills/", import.meta.url));
    const settings = mailSettingsOf(services.get(CONFIGURATION), {
      testing: context.config.testing,
      native: context.config.nativeMail,
    });
    const repository = services.get(MAIL_REPOSITORY);
    const native = nativeProvider((workspace) => settings.nativeConnection(workspace), { repository });
    const provider: SelfHostedMailBackend & { kindOf(workspace: string): Promise<"native"> } = {
      ...native,
      kindOf: async () => "native",
    };
    const memberships = services.find(MEMBERSHIPS);
    services.provide(ORGANIZATION_SENDERS, { async addresses(workspace, service) {
      return (await repository.bindings(workspace, service)).filter(activeOrganizationSender).map(binding => binding.address);
    } });
    const events = services.find(EVENTS);
    const audit = services.find(AUDIT_LOG);
    // Organization & personal Takeout data export (BP37): exports non-secret mailbox metadata, aliases,
    // delivery records and (for org-wide exports) org filtering rules — never credentials, passwords or tokens.
    services.find(DATA_EXPORTERS)?.register({
      id: "mail",
      name: "Mail",
      description: "Mailbox assignments, email aliases, delivery metadata and organization mail rules (excluding all credentials and tokens).",
      moduleId: "mail",
      async export(request, writer) {
        const userFilter = request.users ? new Set(request.users) : undefined;
        const bindings = (await repository.bindings(request.workspace))
          .filter((entry) => !userFilter || userFilter.has(entry.user))
          .map((entry) => ({
            user: entry.user,
            address: entry.address,
            provider: entry.provider,
            state: entry.state,
            kind: entry.kind ?? "personal",
            ...(entry.name ? { name: entry.name } : {}),
            createdAt: entry.createdAt,
          }));
        const addresses = new Set(bindings.map((entry) => entry.address));
        const aliases = (await repository.aliases(request.workspace))
          .filter((entry) => !userFilter || addresses.has(entry.mailbox))
          .map((entry) => ({ alias: entry.alias, mailbox: entry.mailbox, createdAt: entry.createdAt }));
        writer.addJson("mailboxes.json", { workspace: request.workspace, bindings, aliases });
        if (!userFilter) {
          const rules = (await repository.orgRules(request.workspace)).map((rule) => ({
            id: rule.id,
            name: rule.name,
            direction: rule.direction,
            enabled: rule.enabled,
            priority: rule.priority,
            action: rule.action,
            createdAt: rule.createdAt,
            updatedAt: rule.updatedAt,
          }));
          writer.addJson("rules.json", { workspace: request.workspace, rules });
        }
      },
    });
    // The providers reach a person's mailbox only with that person's sealed credential, which accounts opens.
    let imap: ReturnType<typeof imapProvider> | undefined;
    let microsoft: ReturnType<typeof microsoftProvider> | undefined;
    const origin = () => new URL(context.config.url ?? `http://localhost:${context.config.port}`).origin;
    // G7: where each provider keeps the organization's mail, asked of its residency policy where the region module is (G9).
    const region = services.find(REGION_POLICY);
    const regions = mailRegions(settings, region);
    region?.declareProviders("mail", async (workspace) => {
      const external = await regions.placements(workspace);
      return [{
        id: "mail.workspace",
        name: "Workspace mailbox store",
        kind: "database",
        region: region.homeRegion?.() ?? "local-primary",
        stores: true,
        processes: false,
        private: true,
      }, ...external];
    });
    const accounts = createAccounts({
      settings, repository, secrets: services.find(SECRETS), events, audit, origin, regions,
      checkImap: (server, secret) => imap!.check(server, secret),
      probeShared: (workspace, access) => microsoft!.probe(workspace, access),
    });
    imap = imapProvider(accounts.credentials);
    microsoft = microsoftProvider(accounts.credentials);
    const registry = services.find(CAPABILITIES);
    const storageQuota = services.find(STORAGE_QUOTA_PORT);
    storageQuota?.registerContributor({
      app: "mail",
      async measure(_workspace, snapshots) {
        let totalBytes = 0;
        const byUser: Record<string, number> = {};
        for (const snap of snapshots) {
          const bytes = Math.max(0, snap.bytes);
          totalBytes += bytes;
          if (snap.subjectKind === "user") {
            byUser[snap.subjectId] = (byUser[snap.subjectId] ?? 0) + bytes;
          }
        }
        return { totalBytes, byUser };
      },
    });
    const tasks = services.find(TASKS);
    const service = createMail({
      ...(tasks && { undo: { tasks, cipher: sealer(() => secretKey(context.config.secretKey, join(context.config.data, "secret.key"))) } }),
      directory: () => services.find(ADDRESS_BOOK_DIRECTORY),
      memberships, adminPrivileges: services.find(ADMIN_PRIVILEGES), addressBook: () => services.find(ADDRESS_BOOK), trustedDomains: services.find(TRUSTED_DOMAINS), serviceAccounts: services.find(SERVICE_ACCOUNTS), reviewers: () => services.find(FLOW_TASK_REVIEWERS),
      settings, configuration: services.get(CONFIGURATION), provider, repository, events, audit, accounts, origin, registry, models: services.find(MODELS), documents: services.find(DOCUMENTS), regions, storageQuota,
      get aiDisclosure() { return services.find(AI_DISCLOSURE_PORT); },
      providers: { gmail: gmailProvider(accounts.credentials), microsoft, imap },
      ...(memberships ? {
        activeMember: (workspace: string, user: string, committing: boolean) => {
          const lookup = async () => (await memberships.of(user)).some(org => org.id === workspace);
          return committing && memberships.withTransactionReads ? memberships.withTransactionReads(lookup) : lookup();
        },
        people: (workspace: string, ids: string[]) => memberships.people(workspace, ids),
      } : {}),
    });
    if (registry) services.find(PASSAGE_SOURCES)?.registerQuery("mail.message",
      mailKnowledge(registry, repository, services.find(ACCOUNT_ADDRESSES), services.find(MEMBERSHIPS), service.searchDetails));
    services.provide(LOCAL_MAILBOXES, service.external.localMailboxes);
    const sender = services.find(OUTBOUND_MAIL);
    if (context.config.url && events && memberships && tasks) {
      welcomeNewMailboxes(events, { page: origin(), memberships, repository, settings, tasks, sender, localize: services.find(LOCALIZATION)?.resolve,
        deliverLocal: async (workspace, address, id, message, retry) => (await provider.client(workspace)).welcomeLocal(address, id, message, retry),
      });
    }
    const imports = mailImports(repository, importWorker(settings, accounts.credentials, accounts.allowed, accounts.importOAuth, checkProviderLogin, (workspace) => provider.client(workspace)), tasks, events, services.find(NOTIFICATIONS),
      memberships, settings.personalImports, accounts.importOAuth);
    const importJobs = createMailImportJobs({
      repository, settings, mailClientOf: (workspace) => provider.client(workspace),
      secrets: services.find(SECRETS), events, memberships,
    });
    // Secrets are entered directly in a human session. A generic capability may pass its input to an approval or automation.
    for (const path of [mailImportPrivateSourceRoute, mailPersonalImportPrivateSourceRoute]) {
      context.app.post<{ Body: PrivateImportLogin }>(path, {
        preHandler: context.allow("write"), schema: { tags: ["mail"], summary: "Test a sign-in used only by this mail import",
          body: mailImportPrivateSourceSchema, response: { 200: mailImportViewSchema } },
      }, async (request, reply) => {
        try { return await imports.privateLogin(contextFor(request.principal!, "http", request.id), request.body, path === mailPersonalImportPrivateSourceRoute); }
        catch (failure) {
          if (isWorkspaceError(failure)) {
            const status: Partial<Record<typeof failure.code, number>> = { invalid_input: 400, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412 };
            return reply.code(status[failure.code] ?? 503).send(failure.toBody());
          }
          return reply.code(503).send({ code: "unavailable", message: "The private sign-in could not be checked." });
        }
      });
    }
    context.app.post<{ Body: { id: string; revision: number; personal: boolean } }>(mailImportOAuthStart, {
      preHandler: context.allow("write"), schema: { tags: ["mail"], summary: "Authorize a selected IMAP import at the source provider",
        body: { type: "object", additionalProperties: false, required: ["id", "revision", "personal"], properties: {
          id: { type: "string", format: "uuid" }, revision: { type: "integer", minimum: 0 }, personal: { type: "boolean" } } } },
    }, async (request, reply) => {
      try { return await imports.beginOAuth(contextFor(request.principal!, "http", request.id), request.body); }
      catch (failure) {
        if (isWorkspaceError(failure)) {
          const status: Partial<Record<typeof failure.code, number>> = { forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412, not_configured: 412 };
          return reply.code(status[failure.code] ?? 503).send(failure.toBody());
        }
        return reply.code(503).send({ code: "unavailable", message: "The mail service could not start authorization." });
      }
    });
    const ai = createMailAi({
      models: services.find(MODELS),
      registry,
      connectors: () => services.find(OUTSIDE_CONNECTIONS_PORT),
      accountAddresses: () => services.find(ACCOUNT_ADDRESSES),
      memberships,
      time: services.find(TIME),
      use: (asked, addr, need) => service.use(asked, addr, need),
      thread: (asked, input) => service.thread(asked, input),
      search: (asked, input) => service.search(asked, input),
      draftSave: (asked, input) => service.draftSave(asked, input),
    });
    const capabilities = mailCapabilities(service, accounts, imports, importJobs, ai);
    const requests = services.find(REQUESTS);
    requests?.registerReviewInput("mail.message.send", ({ mailbox, to, cc, bcc, subject, text }) => {
      if (typeof mailbox !== "string" || !Array.isArray(to)) return;
      // Attachment names and versions are already in the confirmed facts. Never copy their bytes into a preview.
      return { mailbox, to, ...(cc !== undefined && { cc }), ...(bcc !== undefined && { bcc }),
        ...(subject !== undefined && { subject }), ...(text !== undefined && { text }) };
    });
    // BP23: Strip all credentials, raw CSV lines, and archive message content before agent approval requests are persisted.
    requests?.registerReviewInput("mail.import.job.create", ({ name, provider, host, port, security, folderMap, items, csv, runNow }) => {
      const safeItems = Array.isArray(items)
        ? items.map((entry) => {
          const row = entry as Record<string, unknown>;
          return {
            ...(typeof row.sourceAddress === "string" ? { sourceAddress: row.sourceAddress } : {}),
            ...(typeof row.targetAddress === "string" ? { targetAddress: row.targetAddress } : {}),
            ...(typeof row.sourceUser === "string" ? { sourceUser: row.sourceUser } : {}),
          };
        })
        : undefined;
      return {
        ...(typeof name === "string" ? { name } : {}),
        ...(typeof provider === "string" ? { provider } : {}),
        ...(typeof host === "string" ? { host } : {}),
        ...(typeof port === "number" ? { port } : {}),
        ...(typeof security === "string" ? { security } : {}),
        ...(folderMap !== undefined ? { folderMap } : {}),
        ...(safeItems !== undefined ? { items: safeItems } : {}),
        ...(typeof csv === "string" && csv.length > 0 ? { hasCsv: true } : {}),
        ...(typeof runNow === "boolean" ? { runNow } : {}),
      };
    });
    requests?.registerReviewInput("mail.import.job.retry", ({ jobId, credentials }) => ({
      ...(typeof jobId === "string" ? { jobId } : {}),
      ...(credentials && typeof credentials === "object" ? { hasReplacementCredentials: Object.keys(credentials as object).length > 0 } : {}),
    }));
    requests?.registerReviewInput("mail.import.personal.job.start", ({
      sourceKind, targetAddress, name, provider, host, port, security, sourceAddress, sourceUser, folderMap, targetFolder, content, messages, runNow,
    }) => ({
      ...(typeof sourceKind === "string" ? { sourceKind } : {}),
      ...(typeof targetAddress === "string" ? { targetAddress } : {}),
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof provider === "string" ? { provider } : {}),
      ...(typeof host === "string" ? { host } : {}),
      ...(typeof port === "number" ? { port } : {}),
      ...(typeof security === "string" ? { security } : {}),
      ...(typeof sourceAddress === "string" ? { sourceAddress } : {}),
      ...(typeof sourceUser === "string" ? { sourceUser } : {}),
      ...(folderMap !== undefined ? { folderMap } : {}),
      ...(typeof targetFolder === "string" ? { targetFolder } : {}),
      ...(typeof content === "string" && content.length > 0 ? { hasArchiveContent: true } : {}),
      ...(Array.isArray(messages) ? { messageCount: messages.length } : {}),
      ...(typeof runNow === "boolean" ? { runNow } : {}),
    }));

    // A mailbox is read by whoever may use it as Mail decides (MAIL-004): the live channel and subscriptions ask this
    // before they send anyone a mailbox's events, such as new mail arriving; nobody else learns it exists.
    services.find(AUTHORIZATION)?.register({
      type: MAILBOX_RESOURCE,
      async resolve(workspace, ids, asked) {
        const readable = new Set<string>();
        for (const mailbox of await service.mailboxes({ ...asked, workspace }).catch(() => [])) {
          if (!mailbox.rights.read) continue;
          if (isSelfHostedProvider(mailbox.provider) && mailbox.kind === "delegated") {
            if (!ids.some(id => id.trim().toLowerCase() === mailbox.address)) continue;
            try { await service.folders({ ...asked, workspace }, { mailbox: mailbox.address }); } catch { continue; }
          }
          readable.add(mailbox.address);
        }
        return new Map(ids.map((id): [string, Placement] => [id, readable.has(id.trim().toLowerCase()) && asked.actor.kind !== "system"
          ? { owner: asked.actor.id, parents: [], boundary: { id, role: "viewer" } } : { owner: "", parents: [], boundary: { id, hidden: true } }]));
      },
    });

    // The organization's own mail server for the workspace's own mail (K3): whoever sends it chooses this way when the
    // organization's administrators did, and hands each message here. Mail names the port as optional, so it starts
    // after its provider and offers nothing where there is none.
    sender?.register?.({ server: dynamicSelfHostedOutbound({ settings }) });

    // LK5 (CHAT-144): deliver a forwarded workspace message strictly into the caller's own workspace mailbox.
    const ownWorkspaceMailbox = async (asked: ExecutionContext) => {
      if (asked.actor.kind === "service" || asked.actor.kind === "system") return undefined;
      if (!await context.isOn(asked.workspace, { fresh: true })) return undefined;
      if (await settings.mode(asked.workspace) === "off") return undefined;
      const list = await service.mailboxes(asked).catch(() => []);
      return list.find((mailbox) => isSelfHostedProvider(mailbox.provider) && mailbox.kind === "personal");
    };
    services.provide(INBOX_FORWARD, {
      async available(asked) {
        return Boolean(await ownWorkspaceMailbox(asked));
      },
      async deliver(asked, message) {
        if (!await context.isOn(asked.workspace, { fresh: true })) {
          throw new WorkspaceError("not_enabled", "Mail is turned off for this organization.");
        }
        const mailbox = await ownWorkspaceMailbox(asked);
        if (!mailbox) {
          throw new WorkspaceError("not_configured", "You do not have a workspace mailbox to forward messages to.");
        }
        await regions.check(asked, isSelfHostedProvider(mailbox.provider) ? mailbox.provider : await provider.kindOf(asked.workspace));
        const subject = message.subject.trim().slice(0, 300) || "Forwarded message";
        const bodyText = message.link && !message.text.includes(message.link)
          ? `${message.text}\n\n${message.link}`
          : message.text;
        const client = await provider.client(asked.workspace);
        const delivered = await client.deliverInbound(mailbox.address, {
          from: mailbox.address,
          to: [mailbox.address],
          subject,
          text: bodyText,
          ...(message.html ? { html: message.html } : {}),
          folder: "inbox",
        });
        return { id: delivered.id };
      },
    });

    // Where Google and Microsoft send a person back after they signed in (MAIL-007): their own session finishes the
    // connection through mail.account.finish, and Web Mail opens the mailbox or says why it was not connected.
    context.app.get<{ Querystring: { state?: string; code?: string; error?: string } }>(OAUTH_CALLBACK, {
      preHandler: context.allow("write"),
      schema: {
        summary: "Come back from signing in at Google, Microsoft or the IMAP servers' sign-in service", tags: ["mail"],
        description: "Where the organization's application at Google, Microsoft or its IMAP servers' sign-in service sends its person back with a code, or an error, and the state mail.account.connect or mail.account.imap.connect gave. Finishes the connection as mail.account.finish does and goes on to Web Mail.",
        querystring: { type: "object", properties: { state: { type: "string", maxLength: 200 }, code: { type: "string", maxLength: 4000 }, error: { type: "string", maxLength: 200 } } },
      },
    }, async (request, reply) => {
      const { state, code, error } = request.query;
      const asked = contextFor(request.principal!, "http", request.id);
      const input = { state: state ?? "", ...(code ? { code } : {}), ...(error ? { error: error.slice(0, 200) } : {}) };
      try {
        if (state?.startsWith(importStatePrefix)) {
          const imported = await imports.finishOAuth(asked, state, error ? undefined : code);
          const destination = imported.personal ? `/#/mail/${encodeURIComponent(imported.target)}/inbox?import=${imported.status}`
            : "/#/admin/p/mail.settings" + (imported.status === "ready" ? "" : "/import-" + imported.status);
          return reply.redirect(destination, 303);
        }
        const finished = (registry ? await registry.execute("mail.account.finish", input, asked) : await accounts.finish(asked, input)) as { account: { address: string } };
        return reply.redirect(`/#/mail/${encodeURIComponent(finished.account.address)}/inbox`, 303);
      } catch (failure) {
        // The page says why in the person's language; nothing the provider said is passed on.
        const why = error ? "denied" : failure instanceof WorkspaceError && failure.code === "not_found" ? "unknown" : failure instanceof WorkspaceError && /too long/.test(failure.message) ? "expired" : "failed";
        return reply.redirect(`/#/mail?connect=${why}`, 303);
      }
    });
    registerMailInternalGateway({
      external: service.external,
      app: context.app,
      internalSecret: () => context.config.nativeMail.internalSecret,
      repository,
      settings,
      authorization: () => services.find(AUTHORIZATION),
      identity: () => services.find(IDENTITY),
      memberships: () => services.find(MEMBERSHIPS),
      events,
      clientOf: (workspace) => provider.client(workspace),
    });

    return { capabilities, status: () => ({ ready: true }) };
  },
} satisfies ServerModule;
