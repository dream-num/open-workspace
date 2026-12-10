import { ATTENTION_CARDS_SETTING } from "@open-workspace/core/attention";
import type { ConfigScope } from "@open-workspace/core/configuration";
import { DEFAULT_MENTION_DELAY_SECONDS, MENTION_DELAY_SETTING, MOST_MENTION_DELAY_SECONDS } from "@open-workspace/core/mention";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

/*
 * The notifications module's settings. What an organization may narrow: whether notifications leave for phones, and
 * how long its lists keep them. The credentials of the push services are secrets, the deployment's by its variables
 * (docs/preparation.md lists the accounts they come from) or an organization's own where it ships an app of its own.
 * The addresses of the services are the deployment's alone, so that nobody below it can point the server elsewhere.
 */

const organization = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
const deployment = { scopes: [] as ConfigScope[], version: 1, effect: "live" as const };
const address = (key: string, label: string, value: string, of: string): ServerConfigDefinition =>
  ({ ...deployment, key, type: "url", default: value, label, description: `The address of ${of}. Change it only to reach the service through a relay of the deployment's own.` });
const text = (key: string, label: string, description: string): ServerConfigDefinition => ({ ...organization, key, type: "string", label, description });
const secret = (key: string, label: string, description: string): ServerConfigDefinition => ({ ...organization, key, type: "secret", label, description });

export const notificationSettings: ServerConfigDefinition[] = [
  { ...organization, key: "notifications.push.enabled", type: "boolean", default: true, narrows: true, label: "Push notifications",
    description: "Whether notifications are sent to people's phones. Off, they are still shown in the page." },
  { ...organization, key: "notifications.retentionDays", type: "integer", default: 30, minimum: 1, maximum: 365, narrows: true, label: "Days notifications are kept",
    description: "How long a notification stays in a person's list, in days. 30 is how long Microsoft Teams keeps its activity feed; Google publishes none for its notification lists." },
  { ...organization, key: "notifications.attention.p0DailyCap", type: "integer", default: 5, minimum: 1, maximum: 50, narrows: true, label: "P0 daily interruption cap",
    description: "Maximum immediate P0 popups per person per day before excess P0 items remain in the bell with popups suppressed and an administrator tuning alert raised. Default 5 follows published PagerDuty alert-fatigue guidance." },
  { ...organization, key: "notifications.attention.p0EscalationMinutes", type: "integer", default: 30, minimum: 1, maximum: 240, narrows: true, label: "P0 escalation interval (minutes)",
    description: "Minutes an unhandled P0 waits during working hours before re-pushing to phones, and again before escalating to the calendar delegate or next holder. Default 30 follows ITIL and PagerDuty escalation practice." },
  { ...organization, key: "notifications.attention.cardCollapseSeconds", type: "integer", default: 30, minimum: 5, maximum: 300, narrows: true, label: "Attention card auto-collapse (seconds)",
    description: "Default seconds before an untouched P1 or P2 bottom-right card collapses into the bell without being marked seen. P0 cards never auto-collapse. Default 30 follows Material/WCAG non-blocking toast guidance." },
  { ...organization, key: ATTENTION_CARDS_SETTING, type: "boolean", default: true, narrows: true, label: "Attention cards",
    description: "Whether what concerns a person may also show as a card at the bottom right of the page. Off, nothing shows as a card for anyone in the organization; everything is still in the bell's list and count, and on phones. Each person can further keep a kind of notification from showing as a card in their own settings." },
  { ...organization, key: MENTION_DELAY_SETTING, type: "integer", default: DEFAULT_MENTION_DELAY_SECONDS, minimum: 0, maximum: MOST_MENTION_DELAY_SECONDS, label: "Delay before a mention is told (seconds)",
    description: "How long a mention waits before the person named is told, in seconds. Until then whoever made it can undo it, and removing the mention cancels it. 0 tells at once. The default of 5 and the most of 30 are Gmail's for Undo Send: five seconds by default (blog.google, \"How to undo send in Gmail for up to 30 seconds\") and a cancellation period of 5, 10, 20 or 30 seconds (support.google.com/mail/answer/2645922)." },
  { ...organization, key: "notifications.attention.kindOverrides", type: "list", default: [], label: "Attention per-kind priority & escalation overrides",
    description: "Optional organization overrides formatted as `<kind>:<level>[:<escalationMinutes>]` (for example `approvals.request.pending:P1:15`) adjusting default priority and P0 escalation timing per attention kind." },
  { ...organization, key: "notifications.mail.enabled", type: "boolean", default: true, narrows: true, label: "Notification mail",
    description: "Whether notifications that apps send by mail, such as calendar invitations, reach people's mailboxes. Off, they are still in the list and on phones. Google Calendar sends invitations by mail the same way." },
  { ...deployment, key: "notifications.push.ttlSeconds", type: "integer", default: 2_419_200, minimum: 60, maximum: 2_419_200, label: "Life of a push",
    description: "How long a push service keeps a notification for a phone it cannot reach, in seconds. Four weeks is Firebase Cloud Messaging's default and its most." },
  { ...organization, key: "notifications.oemCalls.enabled", type: "boolean", default: false, label: "Dedicated Android manufacturer call gateway",
    description: "Route incoming calls and withdrawals on Huawei, Honor, Xiaomi, OPPO and vivo to the deployment's gateway for approved native call channels." },
  { ...deployment, key: "notifications.oemCalls.endpoint", type: "url", label: "Manufacturer call gateway URL",
    description: "HTTPS address of the deployment's native call adapter. It receives the device token, caller and expiry for each invitation." },
  secret("notifications.oemCalls.token", "Manufacturer call gateway bearer token", "The gateway's credential for this organization."),

  text("notifications.apns.keyId", "APNs key id", "The 10-character id of the Apple Push Notifications key (.p8) the iOS app's team made."),
  text("notifications.apns.teamId", "Apple team id", "The id of the Apple developer team the iOS app belongs to."),
  secret("notifications.apns.key", "APNs key", "The content of the .p8 key file, with VoIP pushes allowed for calls."),
  address("notifications.apns.endpoint", "APNs address", "https://api.push.apple.com", "Apple's push service"),
  address("notifications.apns.sandboxEndpoint", "APNs sandbox address", "https://api.sandbox.push.apple.com", "Apple's push service for development builds"),

  secret("notifications.fcm.serviceAccount", "FCM service account", "The JSON key file of a service account of the Android app's Firebase project, allowed to send messages."),
  address("notifications.fcm.endpoint", "FCM address", "https://fcm.googleapis.com", "Firebase Cloud Messaging"),
  address("notifications.fcm.tokenEndpoint", "Google token address", "https://oauth2.googleapis.com/token", "Google's token endpoint"),

  text("notifications.huawei.appId", "Huawei app id", "The app's id in AppGallery Connect, which is also its OAuth client id."),
  secret("notifications.huawei.appSecret", "Huawei app secret", "The app's secret in AppGallery Connect."),
  address("notifications.huawei.endpoint", "Huawei push address", "https://push-api.cloud.huawei.com", "Huawei's Push Kit"),
  address("notifications.huawei.tokenEndpoint", "Huawei token address", "https://oauth-login.cloud.huawei.com/oauth2/v3/token", "Huawei's token endpoint"),

  text("notifications.honor.appId", "Honor app id", "The app's id on Honor's developer site."),
  text("notifications.honor.clientId", "Honor client id", "The client id of the app's push service on Honor's developer site."),
  secret("notifications.honor.clientSecret", "Honor client secret", "The client secret of the app's push service on Honor's developer site."),
  address("notifications.honor.endpoint", "Honor push address", "https://push-api.cloud.honor.com", "Honor's push service"),
  address("notifications.honor.tokenEndpoint", "Honor token address", "https://iam.developer.honor.com/auth/token", "Honor's token endpoint"),

  secret("notifications.xiaomi.appSecret", "Xiaomi app secret", "The app's AppSecret on Xiaomi's developer site, which authorizes Mi Push."),
  address("notifications.xiaomi.endpoint", "Xiaomi push address", "https://api.xmpush.xiaomi.com", "Xiaomi's Mi Push"),

  text("notifications.oppo.appKey", "OPPO app key", "The app's AppKey on OPPO's open platform."),
  secret("notifications.oppo.masterSecret", "OPPO master secret", "The app's MasterSecret on OPPO's open platform."),
  address("notifications.oppo.endpoint", "OPPO push address", "https://api.push.oppomobile.com", "OPPO's push service"),

  text("notifications.vivo.appId", "vivo app id", "The app's AppID on vivo's open platform."),
  text("notifications.vivo.appKey", "vivo app key", "The app's AppKey on vivo's open platform."),
  secret("notifications.vivo.appSecret", "vivo app secret", "The app's AppSecret on vivo's open platform."),
  address("notifications.vivo.endpoint", "vivo push address", "https://api-push.vivo.com.cn", "vivo's push service"),
];
