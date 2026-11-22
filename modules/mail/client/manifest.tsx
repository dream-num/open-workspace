import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Mail } from "@open-workspace/client-core/ui/icons";

registerMessages("mail", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Mail: Web Mail following Gmail (docs/ui/mail.md), for the mailboxes a person may use on the organization's
 * Stalwart instance and, as their packages come, at Gmail, Microsoft 365 and any IMAP server. The page loads when Mail
 * is opened, so the first script carries only this manifest (MAIL-092).
 */
export const mail: AppManifest = {
  id: "mail",
  name: "Mail",
  color: "#d93025",
  icon: Mail,
  description: "Email for your organization: conversations, labels and search.",
  Page: lazy(() => import("./WebMail")),
  title: (route, _files, t) => {
    const view = route.split("/")[3];
    return view && !view.startsWith("search-") && !view.startsWith("label-") ? t(`mail.view.${view}`) : undefined;
  },
};
