import { join } from "node:path";
import { attentionEvents } from "@open-workspace/core/attention";
import { translateSettings } from "@open-workspace/core/configuration";
import { mentionHoldEvents } from "@open-workspace/core/mention";
import { NOTIFICATION_INBOX, noticeEvents, notificationEvents } from "@open-workspace/core/notification";
import { INSIDE_AGENT_FEED } from "@open-workspace/server-core/agent-feed";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { EMERGENCY_STOP_PORT } from "@open-workspace/server-core/aiops";
import { AWAY_DELEGATE_PORT, CALENDAR_OOO_PORT } from "@open-workspace/server-core/approvals";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { ATTENTION_METRICS_PORT, MENTION_ALERTS, MENTION_DELAY, NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { OUTBOUND_MAIL } from "@open-workspace/server-core/outbound-mail";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { TASKS } from "@open-workspace/server-core/tasks";
import { attentionCapabilities, createAttentionEngine } from "./attention.ts";
import { notificationCapabilities } from "./capabilities.ts";
import { createMentionHolds } from "./mentions.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";
import { createApns } from "./push/apns.ts";
import { testEndpoints } from "./push/endpoints.ts";
import { createFcm } from "./push/fcm.ts";
import { createHonor, createHuawei, createOppo, createVivo, createXiaomi } from "./push/makers.ts";
import { NOTICE_APP, noticeCapabilities } from "./notices.ts";
import { REQUEST_APP, requestContext, requestNotification } from "./requests.ts";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { createRenderer, loadRenderer } from "./render.ts";
import { NOTIFICATIONS_REPOSITORY } from "./repository.ts";
import { createNotifications } from "./service.ts";
import { notificationSettings } from "./settings.ts";
import { testOutbox } from "./test-mail.ts";
import { appOf, handleEvent, listenedTypes, reconcileChatRead } from "./sources.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * Tells each person what concerns them, in their language and time zone (K3; design/clients.md, section 2): a list in
 * the page behind a bell, and push to their phones through Apple's service, Google's, and the phone makers' own.
 *
 * Other modules reach it two ways. One that publishes `<module>.mention.created`, and Chat and calls with their own
 * events, are listened to through the event registry (sources.ts). Any module may also hand over a notification
 * directly through the `NOTIFICATIONS` port, with texts from its own catalog. Either way a notification is kept as
 * what happened and rendered per reader (GLB-025), and each person is told once (PEO-006). A mention is told after
 * the delay the organization sets, and not at all when it is taken back first (MN1, decision 0094; mentions.ts).
 */
export const notifications: ServerModule = {
  manifest: {
    id: "notifications", version: "0.1.0", platform: PLATFORM_API,
    requires: [NOTIFICATIONS_REPOSITORY, CONFIGURATION, TASKS],
    optional: [
      EVENTS, LOCALIZATION, MEMBERSHIPS, IDENTITY, AUTHORIZATION, OUTBOUND_MAIL, CAPABILITIES, REQUESTS, INSIDE_AGENT_FEED,
      { ...CALENDAR_OOO_PORT, lookup: "on-use" },
      { ...AWAY_DELEGATE_PORT, lookup: "on-use" },
      { ...EMERGENCY_STOP_PORT, lookup: "on-use" },
      { ...ADMIN_PRIVILEGES, lookup: "on-use" },
      { ...MINIMUM_GROUP_SIZE, lookup: "on-use" },
      MENTION_ALERTS,
    ],
    provides: [NOTIFICATIONS, ATTENTION_METRICS_PORT, MENTION_DELAY], configuration: translateSettings(notificationSettings, { "zh-CN": settingsZhCN }), events: [...notificationEvents, ...mentionHoldEvents, ...noticeEvents, ...attentionEvents],
    privileges: [
      {
        id: "notifications.gateway.read",
        name: "Push gateway diagnostics",
        description: "Checks deployment-level mobile push notification gateway connectivity.",
        acts: ["read"],
        resourceKinds: ["workspace.deployment"],
        departmentScopable: false,
        deploymentOnly: true,
      },
      {
        id: "notifications.attention.admin",
        name: "Attention pacing and tuning",
        description: "Manages P0 daily caps, escalation pacing, aggregate attention metrics, and P0 cap tuning alerts.",
        acts: ["read", "edit"],
        resourceKinds: ["notifications.attention"],
        departmentScopable: false,
        settingPrefixes: ["notifications."],
        capabilities: [
          "notifications.attention.sweep",
          "notifications.attention.metrics",
          "notifications.attention.capalerts",
          "notifications.attention.capalert.ack",
        ],
      },
    ],
    resourceRoles: [
      { resourceKind: "notifications.device", label: "Push notification device", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "notifications.notification", label: "Workspace notification", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
      { resourceKind: "notifications.preference", label: "Notification preference", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "notifications.notice", label: "Organization announcement", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "notifications.attention", label: "Attention inbox item", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
    ],
    attentionKinds: [
      {
        id: "notifications.request.pending",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["workspace.request.decide", "notifications.attention.act"],
        p0Criteria: "Access or confirmation request blocking an urgent release or expiring within one hour.",
        description: "A workspace confirmation, access, grant, or exception request awaiting the caller's decision.",
      },
      {
        id: "notifications.mention",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; a mention in a comment, message, or task.",
        description: "A person mentioned the caller in a comment, document, message, or task.",
      },
      {
        id: "notifications.notice",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Organization-wide emergency announcement explicitly marked urgent by an administrator.",
        description: "An organization announcement or general workspace notice.",
      },
      {
        id: "notifications.digest",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; scheduled rollup of informational P3 and collapsed-unseen items.",
        description: "A scheduled attention digest collecting informational and collapsed items.",
      },
      {
        id: "notifications.test",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; diagnostic test notification triggered by the caller.",
        description: "A self-triggered test notification verifying device delivery.",
      },
    ],
  },
  async start({ config, app, isOn, modules = [] }, services) {
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    const requests = services.find(REQUESTS);
    await loadRenderer();
    const renderer = createRenderer();
    const providers = [createApns(), createFcm(), createHuawei(), createHonor(), createXiaomi(), createOppo(), createVivo()];
    const protectedTargets = modules.flatMap(manifest => manifest.notificationResources ?? []);
    const service = createNotifications({
      requiresRead: (app, type) => protectedTargets.some(target => target.app === app && target.type === type),
      authorization: () => services.find(AUTHORIZATION),
      repository: services.get(NOTIFICATIONS_REPOSITORY), tasks: services.get(TASKS), renderer, configuration, providers, events,
      localization: services.find(LOCALIZATION), memberships: services.find(MEMBERSHIPS), identity: () => services.find(IDENTITY), isOn,
      requests, personalIdentity: async (workspace, person) => services.find(INSIDE_AGENT_FEED)?.identity?.(workspace, person),
      // Only a server run for the tests lets its fixture point the push services at a stand-in.
      ...(config.testing ? { endpoints: () => testEndpoints } : {}),
      // Notification mail goes through whatever sends the workspace's own mail; in a server for the tests whose fixture
      // catches it, to the fixture's outbox instead.
      mail: () => (config.testing && testOutbox.on ? testOutbox : undefined) ?? services.find(OUTBOUND_MAIL),
      origin: () => config.url ? new URL(config.url).origin : `http://localhost:${config.port}`,
      log: (error) => app.log.error(error),
    });
    service.catalog("notifications", { "en-US": english, "zh-CN": chinese });
    // Administrators' notices are listed under an app of their own, which each person can choose about (K3).
    service.source(NOTICE_APP);
    let cachedActionSigningKey: Buffer | undefined;
    const attention = createAttentionEngine({
      repository: services.get(NOTIFICATIONS_REPOSITORY),
      configuration,
      tasks: services.get(TASKS),
      events,
      memberships: services.find(MEMBERSHIPS),
      localization: services.find(LOCALIZATION),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      calendarOoo: () => services.find(CALENDAR_OOO_PORT),
      awayDelegate: () => services.find(AWAY_DELEGATE_PORT),
      emergencyStop: () => services.find(EMERGENCY_STOP_PORT),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      capabilities: () => services.find(CAPABILITIES),
      actionSigningKey: () => cachedActionSigningKey ??= secretKey(config.secretKey, join(config.data, "secret.key")),
      assertCanHandOver: service.assertCanHandOver,
      renderNotifications: (workspace, stored, user) => service.renderNotifications!(workspace, stored, user),
      notifySystem: async (ctx, request, opts) => {
        const ids: string[] = [];
        const res = await service.notify(ctx, request, {
          stored: (id) => { ids.push(id); },
          ...(opts?.push === false ? { push: false } : {}),
        });
        return { told: res.told, ids };
      },
      log: (error) => app.log.error(error),
    });
    attention.registerKinds(modules.flatMap((manifest) => manifest.attentionKinds ?? []));
    service.attachAttention!(attention);
    services.provide(NOTIFICATIONS, service);
    services.provide(ATTENTION_METRICS_PORT, {
      guardrailSummary: (input) => attention.guardrailSummary(input),
    });
    // A mention is held for the organization's delay before its person is told, for every app alike (MN1).
    const holds = createMentionHolds({
      repository: services.get(NOTIFICATIONS_REPOSITORY), tasks: services.get(TASKS), configuration, events, memberships: services.find(MEMBERSHIPS),
      notify: (context, request, delivery) => service.notify(context, request, delivery), authorization: () => services.find(AUTHORIZATION), isOn,
      // Whether an alert tells its person anything is asked of the module that asked for it, Chat, when it is due.
      alerts: () => services.find(MENTION_ALERTS),
      log: (error) => app.log.error(error),
    });
    // A module with marks of its own for a mention asks how long it is held: nothing where notifications are off.
    services.provide(MENTION_DELAY, { seconds: async (workspace) => !isOn || await isOn(workspace) ? holds.delay(workspace) : 0 });
    // Requests are told to whoever may decide them and to whoever asked, under an app of their own (AP3).
    if (requests) {
      service.source(REQUEST_APP);
      requests.listen(async (news) => { await service.notify(requestContext(news.request.workspace), requestNotification(news)); });
    }

    // A person's notifications are theirs alone: events about an inbox reach its person and nobody else (K2).
    services.find(AUTHORIZATION)?.register({
      type: NOTIFICATION_INBOX,
      async resolve(_workspace, ids, context) {
        return new Map(ids.filter((id) => id === context.actor.id && context.actor.kind !== "system").map((id) => [id, { owner: id, parents: [] }]));
      },
    });

    // The events listened to, by the types the loaded modules declare: mentions of any module, Chat's, calls'.
    const listened = listenedTypes(modules.flatMap((manifest) => manifest.events ?? []));
    for (const type of listened) service.source(type === "files.file.shared" ? "drive" : appOf(type.split(".")[0]));
    if (events && listened.length) events.subscribe({ name: "notifications.sources", types: listened, handle: async (event) => {
      // An event's place in the outbox orders it among the others, however late or often it is handed on.
      const position = Number(await events.position(event.workspace, event.id));
      await handleEvent(event, service, holds, Number.isFinite(position) && position > 0 ? position : Date.parse(event.time));
    } });

    if (events && modules.some(manifest => manifest.events?.some(event => event.type === "chat.read.changed"))) {
      events.subscribe({
        name: "notifications.chat-reads", types: ["chat.read.changed", "notifications.notification.created"],
        handle: event => reconcileChatRead(event, service, services.get(NOTIFICATIONS_REPOSITORY), services.find(MENTION_ALERTS)),
      });
    }

    const pushAllowed = async (workspace: string) => await configuration.value<boolean>("notifications.push.enabled", placesOf(workspace)) ?? true;
    const notices = noticeCapabilities({
      service, repository: services.get(NOTIFICATIONS_REPOSITORY), tasks: services.get(TASKS), events, memberships: services.find(MEMBERSHIPS),
      registry: () => services.find(CAPABILITIES),
    });
    const sweepTimer = config.worker !== "off"
      ? setInterval(() => {
        void attention.sweepEscalations().catch((error) => app.log.error(error));
        void attention.sweepDigests().catch((error) => app.log.error(error));
      }, 60_000)
      : undefined;
    sweepTimer?.unref();
    return {
      capabilities: [...notificationCapabilities(service, pushAllowed, holds), ...notices, ...attentionCapabilities(attention)],
      close() {
        if (sweepTimer) clearInterval(sweepTimer);
        for (const provider of providers) provider.close?.();
      },
    };
  },
};
