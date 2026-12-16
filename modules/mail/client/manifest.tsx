import { lazy, useState } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { registerPersonAction } from "@open-workspace/client-core/people/actions";
import { Mail } from "@open-workspace/client-core/ui/icons";

registerMessages("mail", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

registerPersonAction({
  id: ["mail", "send"].join("."),
  service: "mail",
  order: 20,
  label: "mail.personAction.sendEmail",
  icon: Mail,
  applies: (entry) => (entry.kind === "person" || entry.kind === "group") && Boolean(entry.email),
  run: (entry) => {
    if (!entry.email) return;
    window.location.hash = `#/mail?composeTo=${encodeURIComponent(entry.email)}`;
  },
});

const ChatRail = lazy(() => import("./MailSidebar"));

// A copied Chat link and a new tab open standalone. Only a visit through Mail carries its rail.
function MailCompanionRail() {
  const [fromMail] = useState(() => history.state?.mailRail === true);
  return fromMail ? <ChatRail/> : null;
}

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
  startPage: true,
  Page: lazy(() => import("./WebMail")),
  companionRail: MailCompanionRail,
};
