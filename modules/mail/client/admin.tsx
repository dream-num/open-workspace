import { lazy } from "react";
import { mailExternalPolicySettingKeys, mailPolicySettingKeys } from "@open-workspace/mail-contracts";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("mail", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Admin › Apps › Mail (MAIL-010): how the organization's mail server stands, the ways to set one up, its domains and
 * the connection test. It is the module's own settings page, so the console draws Mail's settings under it: the mode,
 * the instance's address, its administrator and secret.
 */
export const mailPages: AdminPage[] = [
  { id: "mail.settings", section: "apps", name: "Mail", messages: "mail", order: 30, privileges: { organization: [ids.mailPolicyManage] },
    panels: {
      title: "mail.admin.title",
      items: [
        { id: "overview", label: "mail.admin.tabs.overview", help: "mail.admin.tabs.overviewHelp" },
        { id: "domains", label: "mail.admin.tabs.domains", help: "mail.admin.tabs.domainsHelp" },
        { id: "external", label: "mail.admin.tabs.external", help: "mail.admin.tabs.externalHelp",
          picker: {
            label: "mail.admin.providerSettings",
            group: key => key.split(".")[1],
            options: { google: "mail.provider.gmail", microsoft: "mail.provider.microsoft", imap: "mail.admin.imapSettings" },
          },
        },
        { id: "mailboxes", label: "mail.admin.tabs.mailboxes", help: "mail.admin.tabs.mailboxesHelp" },
        { id: "rules", label: "mail.admin.tabs.rules", help: "mail.admin.tabs.rulesHelp" },
        { id: "migration", label: "mail.admin.tabs.migration", help: "mail.admin.tabs.migrationHelp" },
        { id: "delivery", label: "mail.admin.tabs.delivery", help: "mail.admin.tabs.deliveryHelp" },
        { id: "server", label: "mail.admin.tabs.server", help: "mail.admin.tabs.serverHelp" },
      ],
      setting: key => {
        if (/^mail\.(google|microsoft|imap|connect|externalAccounts)\./.test(key)) return "external";
        if (/^mail\.import\./.test(key)) return "migration";
        if (/^mail\.delivery\./.test(key)) return "delivery";
        if (/^mail\.(native\.|selfHosted$)/.test(key)) return "server";
        return "rules";
      },
    },
    managedSettings: [...mailPolicySettingKeys, ...mailExternalPolicySettingKeys], Page: lazy(() => import("./AdminMail")) },
];
