import type { Chat } from "./service.ts";
import type { ChatSettings } from "./settings.ts";

/** One snapshot per recipient search. The dispatcher takes a fresh snapshot immediately before releasing a message. */
export async function outsideAudience(chat: Chat, settings: ChatSettings, workspace: string, conversation: string) {
  const policy = await settings.outsidePolicy(workspace, conversation);
  if (policy.scope !== "all" && (policy.scope !== "groups" || !await chat.permitsDepartment(workspace, conversation, policy.departments))) {
    return () => "policy" as const;
  }
  if (!policy.guests) {
    const members = await chat.repository.activeMemberIds(workspace, conversation);
    const roles = await chat.rolesOf(workspace, members);
    if (members.some(member => !roles.get(member) || roles.get(member) === "guest")) return () => "guests" as const;
  }
  return (target: string) => policy.permits(target) ? undefined : "policy" as const;
}
