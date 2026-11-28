import { createHash } from "node:crypto";
import { setupStepChanged } from "@open-workspace/core/setup";
import type { Events } from "@open-workspace/server-core/events";
import type { LocalizationResolver } from "@open-workspace/server-core/localization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { OutboundMail } from "@open-workspace/server-core/outbound-mail";
import type { MailRepository } from "./repository.ts";
import type { MailSettings } from "./settings.ts";

const copy = {
  "en-US": {
    subject: "Welcome to your Open Workspace", hello: "I'm your Workspace Agent.",
    work: "I can help you read a file you upload, plan this week's calendar, or draft a note inviting your team. Open Agent to choose what to do.",
    guide: "Read the getting-started guide", invite: "Invite a colleague", people: "Find your colleagues", phone: "Open your workspace on your phone",
  },
  "zh-CN": {
    subject: "欢迎来到你的 Open Workspace", hello: "我是你的工作区智能体。",
    work: "我可以帮你阅读上传的文件、安排本周日程，或起草邀请团队成员的消息。打开智能体，选择你想做的事。",
    guide: "阅读入门指南", invite: "邀请同事", people: "查找同事", phone: "在手机上打开工作区",
  },
} as const;

/** The sender owns transport and queue deduplication. Mail chooses only a member's own live Stalwart binding. */
export function welcomeNewMailboxes(events: Events, options: {
  page: string; memberships: Memberships; repository: MailRepository; settings: MailSettings; sender: OutboundMail; localize?: LocalizationResolver;
}) {
  events.subscribe({
    name: "mail.first-day-welcome", types: ["organization.member.joined", "mail.binding.changed", setupStepChanged.type],
    async handle(event) {
      const data = event.data as { userId?: string; user?: string; bound?: boolean };
      const user = event.type === "organization.member.joined" ? data.userId
        : event.type === "mail.binding.changed" ? (data.bound ? data.user : undefined)
        : event.actorkind === "person" ? event.actorid : undefined;
      if (!user || await options.settings.mode(event.workspace) === "off") return;
      const [member, bindings] = await Promise.all([
        options.memberships.of(user).then(entries => entries.find(entry => entry.id === event.workspace)),
        options.repository.bindings(event.workspace, user),
      ]);
      const own = bindings.find(binding => binding.provider === "stalwart" && binding.state === "active" && (!binding.kind || binding.kind === "personal"));
      if (!member || !own || await options.repository.sharedMailbox(event.workspace, own.address)) return;
      if (!await options.sender.ready?.(event.workspace)) return;
      const ui = await options.localize?.({ workspace: event.workspace, user });
      const language = ui?.uiLocale === "zh-CN" ? "zh-CN" : "en-US";
      const words = copy[language];
      const administrator = member.role === "owner" || member.role === "admin";
      const base = options.page + "/#/first-day/" + encodeURIComponent(event.workspace) + "/";
      const text = [words.hello, words.work, "", words.guide + "\n" + base + "guide",
        (administrator ? words.invite : words.people) + "\n" + base + "people", words.phone + "\n" + base + "home"].join("\n\n");
      const id = createHash("sha256").update(JSON.stringify([event.workspace, user])).digest("hex");
      await options.sender.send({ workspace: event.workspace, to: own.address, language, subject: words.subject, text }, { idempotencyKey: "mail.first-day:" + id });
    },
  });
}
