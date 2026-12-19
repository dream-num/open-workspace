import { lazy, Suspense } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { MENTION_DELAY_SETTING } from "@open-workspace/core/mention";
import { Bell } from "@open-workspace/client-core/ui/icons";
import {
  ATTENTION_CARDS_SETTING,
  CARD_COLLAPSE_SECONDS_SETTING,
  KIND_OVERRIDES_SETTING,
  P0_DAILY_CAP_SETTING,
  P0_ESCALATION_MINUTES_SETTING,
} from "@open-workspace/core/attention";

registerMessages("notifications", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

export const adminNotifications: AdminPage = {
  id: "notifications.settings",
  section: "apps",
  name: "Notifications",
  order: 47,
  messages: "notifications",
  panels: {
    title: "notifications.admin.title",
    items: [
      { id: "general", label: "notifications.admin.tabs.general", help: "notifications.admin.tabs.generalHelp" },
      { id: "attention", label: "notifications.admin.tabs.attention", help: "notifications.admin.tabs.attentionHelp" },
      { id: "alerts", label: "notifications.admin.tabs.alerts", help: "notifications.admin.tabs.alertsHelp" },
      { id: "metrics", label: "notifications.admin.tabs.metrics", help: "notifications.admin.tabs.metricsHelp" },
      { id: "push", label: "notifications.admin.tabs.push", help: "notifications.admin.tabs.pushHelp",
        picker: {
          label: "notifications.admin.channel", group: key => key.split(".")[1] === "push" ? undefined : key.split(".")[1],
          options: {
            fcm: "notifications.channel.fcm", apns: "notifications.channel.apns", huawei: "notifications.channel.huawei",
            honor: "notifications.channel.honor", xiaomi: "notifications.channel.xiaomi", oppo: "notifications.channel.oppo",
            vivo: "notifications.channel.vivo", oemCalls: "notifications.channel.calls",
          },
        },
      },
    ],
    setting: key => /^notifications\.(push|apns|fcm|huawei|honor|oppo|vivo|xiaomi|oemCalls)\./.test(key) ? "push" : "general",
  },
  managedSettings: [ATTENTION_CARDS_SETTING, MENTION_DELAY_SETTING, P0_DAILY_CAP_SETTING, P0_ESCALATION_MINUTES_SETTING, CARD_COLLAPSE_SECONDS_SETTING, KIND_OVERRIDES_SETTING],
  privileges: { organization: [ids.notificationsAttentionAdmin] },
  Page: lazy(() => import("./AdminNotifications")),
};

export const pushDiagnostics: AdminPage = { id: "notifications.push", section: "apps", name: "Mobile push", order: 48, unlisted: true,
  messages: "notifications", Page: lazy(() => import("./PushDiagnostics")) };

const NotificationBell = lazy(() => import("./Bell"));

/** Reserve the bell's place before its bundle and unread count arrive. */
function HeaderBell() {
  return <span style={{ display: "inline-flex", flex: "none", width: 40 }}>
    <Suspense fallback={null}><NotificationBell/></Suspense>
  </span>;
}

/**
 * Notifications: what each person is told, in their language and time zone. The bell stands in every product's
 * header, before the launcher, with the list under it; the page, opened from the bell or the account menu, has the
 * whole list and the settings: what each app may tell, desktop notifications in this browser, and the phones push
 * reaches. Delivery loads once per signed-in workspace session, independently of the header and page.
 */
export const notifications: AppManifest = {
  id: "notifications",
  NotificationStream: lazy(() => import("./Stream")),
  name: "Notifications",
  color: "#1a73e8",
  icon: Bell,
  account: () => true,
  header: HeaderBell,
  sessionOverlay: lazy(() => import("./AttentionCard")),
  Page: lazy(() => import("./Notifications")),
  title: (route, _files, t) => route.split("/")[2] === "settings" ? t("notifications.settings") : undefined,
};
