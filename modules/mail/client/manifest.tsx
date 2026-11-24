import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Mail } from "@open-workspace/client-core/ui/icons";

registerMessages("mail", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Mail: Web Mail (E2), laid out as Gmail (docs/ui/mail.md), on the organization's mail server through Mail's
 * capabilities. Its page loads when it is opened: `#/mail/<mailbox>/<folder>`.
 */
export const mail: AppManifest = {
  id: "mail",
  name: "Mail",
  color: "#d93025",
  icon: Mail,
  description: "Email for your organization: conversations, labels and search.",
  Page: lazy(() => import("./WebMail")),
};
