import { lazy } from "react";
import { chatAdminManagedSettings } from "@open-workspace/chat-contracts/settings";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("chat", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Chat in the Admin console, under Apps (CHAT-072): whether the message server runs, the
 * conversations and their members without their messages, and the policies and settings an administrator manages.
 * ChatPolicyPanel and ForwardPolicy already edit the policy and forwarding keys directly.
 */
export const chatPages: AdminPage[] = [
  { id: "chat.settings", section: "apps", name: "Chat", messages: "chat", order: 40, managedSettings: chatAdminManagedSettings, privileges: { organization: [ids.chatPolicyManage] }, Page: lazy(() => import("./AdminChat")) },
];
