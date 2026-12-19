import { agentFaceSchema, agentOwnerBadgeSchema } from "@open-workspace/core/agent-face";
import { attentionLevels, attentionStates } from "@open-workspace/core/attention";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { mentionHoldCapabilities, pendingMentionSchema } from "@open-workspace/core/mention";
import { PUSH_PAYLOAD_VERSION, commentNotificationLevels, editNotificationLevels, pushServices, type CommentNotificationLevel, type DeviceRegistration, type EditNotificationLevel } from "@open-workspace/core/notification";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { MentionHolds } from "./mentions.ts";
import type { NotificationsService } from "./service.ts";

/*
 * What a person does with their notifications, for the page, programs and the native apps alike (K3): read the list,
 * mark it, choose what each app may tell them, and register or remove the phones push reaches. Every one works on the
 * caller's own notifications and devices and nobody else's; there is nothing here for an administrator to read.
 */

const all = { version: 1, module: "notifications", channels: ["http", "mcp", "cli", "automation"], execution: "inline" } as const;
const query = { ...all, kind: "query", effect: "none", idempotent: true, openWorld: false, requires: { scopes: ["read"] } } as const;
const command = { ...all, kind: "command", effect: "write", openWorld: false, requires: { scopes: ["write"] } } as const;
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema & { type: "object" } => ({ type: "object", additionalProperties: false, required, properties });
const answer = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema => ({ type: "object", required, properties });

const person = answer({ id: { type: "string" }, name: { type: "string" }, picture: { type: "string" } }, ["id", "name"]);
const notification = answer({
  id: { type: "string" }, app: { type: "string", description: "The app it comes from, such as chat or calendar." }, category: { type: "string" },
  title: { type: "string", description: "In the caller's language." }, body: { type: "string" }, link: { type: "string", description: "Where it leads, as an address after the workspace's origin." },
  resource: answer({ type: { type: "string" }, id: { type: "string" } }), actor: person, at: { type: "integer", description: "When it happened, in milliseconds since 1970." },
  personalAgent: answer({ id: { type: "string" }, name: { type: "string" }, face: agentFaceSchema, owner: agentOwnerBadgeSchema, state: { type: "string", enum: ["waiting", "done", "blocked"] } }, ["id", "name", "state"]),
  readAt: { type: "integer" }, urgency: { type: "string", enum: ["normal", "high"] },
  level: { type: "string", enum: [...attentionLevels] },
  kind: { type: "string" },
  state: { type: "string", enum: [...attentionStates] },
  decision: { type: "boolean" },
  requiresDetailReview: { type: "boolean" },
}, ["id", "app", "category", "title", "at", "urgency"]);
const unread = { type: "integer", description: "How many of the caller's notifications are unread, in all." };
const preferences = answer({
  apps: { type: "array", items: answer({ app: { type: "string" }, inApp: { type: "boolean", description: "Shown in the list." }, push: { type: "boolean", description: "Sent to the person's phones." } }) },
  pushAllowed: { type: "boolean", description: "Whether the organization sends notifications to phones at all." },
});
const resourceSubscription = answer({
  resource: answer({ type: { type: "string" }, id: { type: "string" } }),
  comments: { type: "string", enum: [...commentNotificationLevels], description: "Comment notifications: all, yours (mentions and replies), or none." },
  edits: { type: "string", enum: [...editNotificationLevels], description: "Content edit notifications: all (added or removed content) or none." },
  updatedAt: { type: "integer" },
}, ["resource", "comments", "edits"]);
const device = answer({
  id: { type: "string" }, service: { type: "string", enum: [...pushServices] }, appId: { type: "string" }, name: { type: "string" }, voip: { type: "boolean", description: "Whether calls ring through CallKit on it." },
  client: answer({ id: { type: "string" }, name: { type: "string" } }), createdAt: { type: "integer" }, seenAt: { type: "integer" },
  revokedAt: { type: "integer" }, revokedBy: { type: "string", enum: ["person", "grant", "service", "membership"] },
}, ["id", "service", "appId", "name", "voip", "createdAt", "seenAt"]);

const definitions = {
  list: {
    ...query, id: "notifications.notification.list", acts: [{ act: "read", resource: "notifications.notification" }],
    description: "Lists the caller's notifications, newest first, each written in the caller's language and time zone, with how many are unread in all. Pass `next` as `before` to read on. Mark them with notifications.notification.read.",
    input: { ...object({
      limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to answer with; 20 unless said." }, before: { type: "string", description: "The id of a notification: answer the ones older than it." },
      sources: { type: "array", minItems: 1, maxItems: 32, description: "Match any of these sources, excluding dismissed entries.",
        items: object({ app: { type: "string", minLength: 1 }, category: { type: "string", minLength: 1 } }, ["app"]) },
      since: { type: "integer", minimum: 0, description: "Include entries since this Unix time in milliseconds." },
      unread: { type: "boolean", description: "Only the unread ones." }, app: { type: "string", description: "Only those of one app, such as chat." },
    }), examples: [{ limit: 5, unread: true }] },
    output: answer({ notifications: { type: "array", items: notification }, unread, next: { type: "string" } }, ["notifications", "unread"]),
  },
  count: {
    ...query, id: "notifications.notification.count", acts: [{ act: "read", resource: "notifications.notification" }],
    description: "Answers how many of the caller's notifications are unread, for a badge on a bell or an app's icon. Read them with notifications.notification.list.",
    input: object({ bySource: { type: "boolean", description: "Also count undismissed unread entries by source and category." } }),
    output: answer({ unread, sources: { type: "array", items: answer({ app: { type: "string" }, category: { type: "string" }, unread }) } }, ["unread"]),
  },
  read: {
    ...command, id: "notifications.notification.read", idempotent: true,
    acts: [{ act: "mark_read", resource: "notifications.notification" }],
    description: "Marks notifications of the caller read, or unread again with read: false: those named by id, as notifications.notification.list gives them, or all. Answers the ids that changed and how many stay unread.",
    input: object({
      ids: { type: "array", items: { type: "string" }, maxItems: 500, description: "The notifications to mark." }, all: { type: "boolean", description: "Every notification of the caller." },
      read: { type: "boolean", description: "False marks them unread again." },
    }),
    output: answer({ changed: { type: "array", items: { type: "string" } }, unread }),
  },
  remove: {
    ...command, id: "notifications.notification.remove", effect: "destructive", idempotent: true,
    acts: [{ act: "delete", resource: "notifications.notification" }],
    description: "Removes notifications from the caller's list for good, by the ids notifications.notification.list gives. Answers the ids that were removed and how many stay unread.",
    input: object({ ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 500 } }, ["ids"]),
    output: answer({ removed: { type: "array", items: { type: "string" } }, unread }),
  },
  test: {
    ...command, id: "notifications.notification.test", effect: "external", idempotent: false, openWorld: true,
    acts: [{ act: "notify", resource: "notifications.notification", reaches: ["outside"] }],
    description: "Sends the caller a test notification: it shows in their list and goes to every phone they registered, through each phone's push service. Answers the notification, to see with notifications.notification.list.",
    input: object({}), output: answer({ notification: { type: "string", description: "Empty when the caller turned notifications of this kind off." } }),
  },
  preferences: {
    ...query, id: "notifications.preference.get", acts: [{ act: "read", resource: "notifications.preference" }],
    description: "Answers what each app may tell the caller: whether its notifications show in their list and whether they go to their phones, for every app that sends any. Change one with notifications.preference.update.",
    input: object({}), output: preferences,
  },
  prefer: {
    ...command, id: "notifications.preference.update", acts: [{ act: "edit", resource: "notifications.preference" }], idempotent: true,
    description: "Changes what one app may tell the caller: in their list (inApp), on their phones (push). An app turned off for the list reaches no phone either. Answers every app's choice, as notifications.preference.get does.",
    input: object({ app: { type: "string", minLength: 1, maxLength: 64, description: "The app, as notifications.preference.get lists it." }, inApp: { type: "boolean" }, push: { type: "boolean" } }, ["app"]),
    output: preferences,
  },
  subscriptionGet: {
    ...query, id: "notifications.subscription.get", acts: [{ act: "read", resource: "notifications.preference" }],
    description: "Reads the caller's comment and edit notification settings for one workspace resource (for example a Drive file). Defaults to comments='yours' and edits='none' when not customized.",
    input: object({ resourceType: { type: "string", minLength: 1, maxLength: 64 }, resourceId: { type: "string", minLength: 1, maxLength: 256 } }, ["resourceType", "resourceId"]),
    output: resourceSubscription,
  },
  subscriptionSet: {
    ...command, id: "notifications.subscription.set", acts: [{ act: "edit", resource: "notifications.preference" }], idempotent: true,
    description: "Sets the caller's comment (all, yours, none) and content edit (all, none) notification levels for a workspace resource such as a Drive file.",
    input: object({
      resourceType: { type: "string", minLength: 1, maxLength: 64 },
      resourceId: { type: "string", minLength: 1, maxLength: 256 },
      comments: { type: "string", enum: [...commentNotificationLevels] },
      edits: { type: "string", enum: [...editNotificationLevels] },
    }, ["resourceType", "resourceId"]),
    output: resourceSubscription,
  },
  subscriptionList: {
    ...query, id: "notifications.subscription.list", acts: [{ act: "read", resource: "notifications.preference" }],
    description: "Lists the workspace resources for which the caller has customized comment or edit notification settings.",
    input: object({ resourceType: { type: "string", minLength: 1, maxLength: 64, description: "Optional resource kind filter, such as drive.file." } }),
    output: answer({ subscriptions: { type: "array", items: resourceSubscription } }),
  },
  devices: {
    ...query, id: "notifications.device.list", acts: [{ act: "read", resource: "notifications.device" }],
    description: "Lists the phones the caller registered for push notifications, with the app that registered each and whether it was revoked and by what. Tokens are never shown. Remove one with notifications.device.revoke.",
    input: object({}), output: { type: "array", items: device },
  },
  register: {
    ...command, id: "notifications.device.register", idempotent: true,
    acts: [{ act: "connect", resource: "notifications.device" }],
    description: "Registers the device an app runs on for push notifications, with the token its push service gave the app; registering a token again renews it. The device belongs to the caller, and to the mobile app's OAuth grant: the grant taken back, it gets nothing. notifications.status.get says which services are set up.",
    input: { ...object({
      service: { type: "string", enum: [...pushServices], description: "apns for iOS; fcm for Android with Google's messaging; the phone maker's service where that is not available." },
      token: { type: "string", minLength: 8, maxLength: 4096, description: "The device token or registration id the service gave the app." },
      voipToken: { type: "string", minLength: 8, maxLength: 4096, description: "iOS: the PushKit token, for calls reported to CallKit. Leave it out where the app may not use CallKit." },
      appId: { type: "string", minLength: 1, maxLength: 255, description: "The app's bundle id or package name." },
      name: { type: "string", maxLength: 120, description: "What the person calls the device." }, environment: { type: "string", enum: ["production", "development"], description: "iOS: development for a build that uses Apple's sandbox." },
    }, ["service", "token", "appId"]), examples: [{ service: "apns", token: "device-token", voipToken: "voip-token", appId: "org.example.workspace", name: "Grace's iPhone" }] },
    output: device,
  },
  revoke: {
    ...command, id: "notifications.device.revoke", acts: [{ act: "revoke", resource: "notifications.device" }], idempotent: true,
    description: "Stops push notifications to one of the caller's devices, by the id notifications.device.list gives: nothing more is sent to it until its app registers again. Answers the device as it is now. A device outside the caller’s own list returns not_found.",
    input: object({ device: { type: "string", description: "The device, as notifications.device.list gives it." } }, ["device"]),
    output: device,
  },
  pendingMentions: {
    ...query, id: mentionHoldCapabilities.pending, acts: [{ act: "read", resource: "notifications.notification" }],
    description: "Lists the mentions the caller made whose people are not told yet: a mention is told only after the organization's delay, and until then its author may take it back with notifications.mention.undo. Answers each with whom it names, where it was made and when its person is told, the soonest first, with the organization's delay in seconds and the server's time. Mentions made by others are never listed.",
    input: object({}),
    output: answer({ mentions: { type: "array", items: pendingMentionSchema }, delaySeconds: { type: "integer", description: "The organization's delay before a mention is told, in seconds; 0 tells at once and holds nothing." },
      at: { type: "integer", description: "The server's time when it answered, in milliseconds since 1970: what is left of a delay is dueAt less this, whatever the caller's own clock says." },
    }),
  },
  undoMention: {
    ...command, id: mentionHoldCapabilities.undo, idempotent: false,
    acts: [{ act: "cancel", resource: "notifications.notification" }],
    description: "Takes back one of the caller's own held mentions, by the id notifications.mention.pending gives, before the organization's delay ends: the person named is never told of it. The text it was written in is not changed; remove the mention there as well if it should not stay. Refused with not_found once the person was told or the mention was taken back, and with conflict while it is being told.",
    input: { ...object({ mention: { type: "string", minLength: 1, description: "The held mention, as notifications.mention.pending gives it." } }, ["mention"]), examples: [{ mention: "3f0c0a0e-5c1e-4f5a-9a51-0d6c5b6d2a10" }] },
    output: answer({ mention: pendingMentionSchema }),
  },
  gateway: {
    ...query, id: "notifications.gateway.check", channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
    acts: [{ act: "read", resource: "workspace.deployment", reaches: ["outside"] }],
    description: "Verifies the configured native call gateway's credentials and protocol for an administrator. The check contains no device token and rings no phones.",
    input: object({}), output: answer({ state: { enum: ["ready", "incomplete", "unavailable", "rejected"] } }),
  },
  status: {
    ...query, id: "notifications.status.get", acts: [{ act: "read", resource: "workspace.deployment" }],
    description: "Lists push services with configured credentials, the organization's switch and the payload version. Supply a test notification of your own to see each provider's delivery receipt.",
    input: object({ test: { type: "string", minLength: 1, description: "A notification from notifications.notification.test." } }),
    output: answer({
      push: { type: "boolean", description: "Whether the organization sends notifications to phones." },
      services: answer(Object.fromEntries(pushServices.map((service) => [service, { type: "boolean" }]))), payloadVersion: { type: "integer" },
      manufacturerCalls: answer({ enabled: { type: "boolean" }, configured: { type: "boolean" } }),
      test: { type: "array", items: answer({ device: { type: "string" }, name: { type: "string" }, service: { type: "string", enum: [...pushServices] },
        state: { type: "string", enum: ["pending", "accepted", "gone", "failed", "disabled"] } }) },
    }, ["push", "services", "payloadVersion"]),
  },
} satisfies Record<string, CapabilityDefinition>;

export function notificationCapabilities(service: NotificationsService, pushAllowed: (workspace: string) => Promise<boolean>, holds: MentionHolds): Capability[] {
  return [
    { definition: definitions.pendingMentions, run: (_input, context) => holds.pending(context) },
    { definition: definitions.undoMention, run: (input, context) => holds.undo(context, (input as { mention: string }).mention) },
    { definition: definitions.list, run: (input, context) => service.list(context, input) },
    { definition: definitions.count, run: (input, context) => service.count(context, input.bySource === true) },
    { definition: definitions.gateway, run: async (_input, context) => ({ state: await service.checkManufacturerCalls(context) }) },
    { definition: definitions.read, run: (input, context) => service.read(context, input) },
    { definition: definitions.remove, run: (input, context) => service.remove(context, (input as { ids: string[] }).ids) },
    {
      definition: definitions.test,
      async run(_input, context) {
        const at = Date.now();
        const key = `test:${context.actor.id}:${context.requestId}`;
        let notification = "";
        await service.notify(context, {
          recipients: [context.actor.id], includeActor: true, app: "notifications", category: "test", key, title: { id: "notifications.test.title" },
          body: { id: "notifications.test.body", params: { time: { instant: new Date(at).toISOString(), style: "time" } } }, link: "/#/notifications",
        }, { stored: id => { notification = id; } });
        return { notification };
      },
    },
    { definition: definitions.preferences, run: (_input, context) => service.preferences(context) },
    { definition: definitions.prefer, run: (input, context) => service.prefer(context, input as { app: string; inApp?: boolean; push?: boolean }) },
    {
      definition: definitions.subscriptionGet,
      run: (input, context) => {
        const { resourceType, resourceId } = input as { resourceType: string; resourceId: string };
        return service.getResourceSubscription(context, { type: resourceType, id: resourceId });
      },
    },
    {
      definition: definitions.subscriptionSet,
      run: (input, context) => {
        const { resourceType, resourceId, comments, edits } = input as { resourceType: string; resourceId: string; comments?: CommentNotificationLevel; edits?: EditNotificationLevel };
        return service.setResourceSubscription(context, { resource: { type: resourceType, id: resourceId }, comments, edits });
      },
    },
    {
      definition: definitions.subscriptionList,
      run: async (input, context) => ({
        subscriptions: await service.listResourceSubscriptions(context, (input as { resourceType?: string }).resourceType),
      }),
    },
    { definition: definitions.devices, run: (_input, context) => service.devices(context) },
    { definition: definitions.register, run: (input, context) => service.register(context, input as unknown as DeviceRegistration) },
    { definition: { ...definitions.revoke, id: "notifications.device.unregister" }, run: (input, context) => service.revoke(context, (input as { device: string }).device) },
    { definition: definitions.revoke, run: (input, context) => service.revoke(context, (input as { device: string }).device) },
    {
      definition: definitions.status,
      run: async (input, context) => ({ push: await pushAllowed(context.workspace), services: await service.services(context.workspace), manufacturerCalls: await service.manufacturerCalls(context.workspace), payloadVersion: PUSH_PAYLOAD_VERSION,
        ...(typeof input.test === "string" ? { test: await service.testDeliveries(context, input.test) } : {}) }),
    },
  ];
}
