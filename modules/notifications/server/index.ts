import { translateSettings } from "@open-workspace/core/configuration";
import { NOTIFICATION_INBOX, noticeEvents, notificationEvents } from "@open-workspace/core/notification";
import { INSIDE_AGENT_FEED } from "@open-workspace/server-core/agent-feed";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { OUTBOUND_MAIL } from "@open-workspace/server-core/outbound-mail";
import { TASKS } from "@open-workspace/server-core/tasks";
import { notificationCapabilities } from "./capabilities.ts";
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
import { appOf, handleEvent, listenedTypes } from "./sources.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * Tells each person what concerns them, in their language and time zone (K3; design/clients.md, section 2): a list in
 * the page behind a bell, and push to their phones through Apple's service, Google's, and the phone makers' own.
 *
 * Other modules reach it two ways. One that publishes `<module>.mention.created`, and Chat and calls with their own
 * events, are listened to through the event registry (sources.ts). Any module may also hand over a notification
 * directly through the `NOTIFICATIONS` port, with texts from its own catalog. Either way a notification is kept as
 * what happened and rendered per reader (GLB-025), and each person is told once (PEO-006).
 */
export const notifications: ServerModule = {
  manifest: {
    id: "notifications", version: "0.1.0", platform: PLATFORM_API,
    requires: [NOTIFICATIONS_REPOSITORY, CONFIGURATION, TASKS], optional: [EVENTS, LOCALIZATION, MEMBERSHIPS, IDENTITY, AUTHORIZATION, OUTBOUND_MAIL, CAPABILITIES, REQUESTS, INSIDE_AGENT_FEED],
    provides: [NOTIFICATIONS], configuration: translateSettings(notificationSettings, { "zh-CN": settingsZhCN }), events: [...notificationEvents, ...noticeEvents],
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
    ],
    resourceRoles: [
      { resourceKind: "notifications.device", label: "Push notification device", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "notifications.notification", label: "Workspace notification", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
      { resourceKind: "notifications.preference", label: "Notification preference", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "notifications.notice", label: "Organization announcement", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
  },
  async start({ config, app, isOn, modules = [] }, services) {
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    const requests = services.find(REQUESTS);
    await loadRenderer();
    const renderer = createRenderer();
    const providers = [createApns(), createFcm(), createHuawei(), createHonor(), createXiaomi(), createOppo(), createVivo()];
    const service = createNotifications({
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
    services.provide(NOTIFICATIONS, service);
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
    for (const type of listened) service.source(appOf(type.split(".")[0]));
    if (events && listened.length) events.subscribe({ name: "notifications.sources", types: listened, handle: (event) => handleEvent(event, service) });

    const pushAllowed = async (workspace: string) => await configuration.value<boolean>("notifications.push.enabled", placesOf(workspace)) ?? true;
    const notices = noticeCapabilities({
      service, repository: services.get(NOTIFICATIONS_REPOSITORY), tasks: services.get(TASKS), events, memberships: services.find(MEMBERSHIPS),
      registry: () => services.find(CAPABILITIES),
    });
    return {
      capabilities: [...notificationCapabilities(service, pushAllowed), ...notices],
      close() { for (const provider of providers) provider.close?.(); },
    };
  },
};
