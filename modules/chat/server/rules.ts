import {
  allowed, refused, type ConversationPermissions, type ExternalPolicy, type FileSharingPolicy, type HistoryPolicy,
  type HistoryToggleRole, type NotificationReason, type NotifyLevel, type ThirdPartyAppsPolicy,
} from "@open-workspace/chat-contracts";
import type { Availability } from "@open-workspace/core/capability";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import type { StoredConversation, StoredMember } from "./repository.ts";

/*
 * Who may do what in a conversation (CHAT-003, CHAT-062 to CHAT-064, CHT-BP-001 to CHT-BP-010) and who is told of a
 * message (CHAT-032), as pure functions the service and its tests share. Each refusal says why, in words and as a name
 * the page translates.
 */

export interface GuestRules { allowed: boolean; whoMayAdd: "none" | "managers" | "members"; directMessages: boolean; createSpaces: boolean }

export interface PolicyRules {
  externalMessaging: ExternalPolicy;
  externalSpaces: ExternalPolicy;
  fileSharing: FileSharingPolicy;
  externalFileSharing: boolean;
  thirdPartyApps: ThirdPartyAppsPolicy;
  historyDefaultLocked: boolean;
  historyToggleAllowedBy?: HistoryToggleRole;
  isAdmin?: boolean;
  hasExternal?: boolean;
  ephemeralEnabled?: boolean;
  /** True for a 1v1 direct conversation whose other participant is departed or erased (OFF2). */
  peerDeparted?: boolean;
  directBlocked?: boolean;
  /** True when the caller is the effective manager of a group conversation (creator, or earliest active non-guest member after creator leaves). */
  isGroupManager?: boolean;
}

const defaultPolicyRules: PolicyRules = {
  externalMessaging: "anyone",
  externalSpaces: "anyone",
  fileSharing: "all",
  externalFileSharing: true,
  thirdPartyApps: "allowed",
  historyDefaultLocked: false,
  historyToggleAllowedBy: "participants",
  hasExternal: false,
  ephemeralEnabled: false,
};

export function permissionsOf(conversation: StoredConversation, member: StoredMember, role: WorkspaceRole | undefined, guests: GuestRules, calls: boolean | Availability = false, voiceMessages = true,
  agents: false | Availability = false, policy: PolicyRules = defaultPolicyRules): ConversationPermissions {
  const guest = role === "guest";
  const manager = member.role === "manager";
  const space = conversation.kind === "space";
  const direct = conversation.kind === "direct";
  const group = conversation.kind === "group";
  const ephemeral = conversation.kind === "ephemeral";
  const ephemeralEnded = ephemeral && conversation.ephemeralEndedAt !== undefined;
  // A person's conversation with themselves is theirs alone: nobody is added, removed, mentioned or called there (BRG-012).
  const own = conversation.kind === "self";
  const isAdmin = policy.isAdmin ?? administers(role);
  const toggleRole = policy.historyToggleAllowedBy ?? "participants";
  const externalConversation = Boolean(policy.hasExternal || conversation.allowsGuests);
  const onlyManagers = (why: string, reason: string) => manager ? allowed : refused(why, reason);
  const blocked = policy.directBlocked ? refused("directUnavailable", "Direct messaging is unavailable.") : undefined;
  const shareFiles = ephemeral ? refused("ephemeral", "Files and attachments aren't available in ephemeral conversations.")
    : policy.fileSharing === "off"
    ? refused("fileSharingOff", "Your organization has turned off file sharing in Chat.")
    : (policy.fileSharing === "internal_only" || !policy.externalFileSharing) && externalConversation
      ? refused("fileSharingExternalOff", "Your organization does not allow file sharing in conversations with external people.")
      : allowed;
  const toggleHistory = ephemeral ? refused("ephemeral", "Ephemeral conversations always keep history off.")
    : own ? refused("self", "Your conversation with yourself keeps its own history.")
    : direct && policy.peerDeparted ? refused("departed", "This conversation is read-only because the other member has left the organization.")
    : guest ? refused("guest", "Guests can't change conversation history.")
    : policy.historyDefaultLocked ? refused("historyLocked", "Your organization has locked conversation history.")
    : toggleRole === "admins"
      ? (isAdmin ? allowed : refused("adminsOnly", "Only organization administrators can change conversation history."))
    : toggleRole === "managers"
      ? (isAdmin || (space && manager) ? allowed : refused("managers", "Only space managers or organization administrators can change conversation history."))
    : (isAdmin || !space || manager ? allowed : refused("managers", "Only the space's managers change conversation history."));
  const post = ephemeralEnded ? refused("ephemeralEnded", "This ephemeral conversation has ended.")
    : (direct || ephemeral) && policy.peerDeparted
      ? refused("departed", "Cannot send messages to a departed member.")
    : ephemeral && !policy.ephemeralEnabled ? refused("ephemeralOff", "Your organization has turned off ephemeral conversations.")
    : (direct || group || ephemeral) && policy.hasExternal && policy.externalMessaging === "off"
    ? refused("externalMessagingOff", "Your organization does not allow direct or group messages with external people.")
    : allowed;
  return {
    post: blocked ?? post,
    addMembers: ephemeral ? refused("ephemeral", "People can't be added to an ephemeral conversation.")
      : own ? refused("self", "Nobody else can be added to your conversation with yourself.")
      : direct ? refused("direct", "People can't be added to a direct message. Start a group conversation instead.")
      : guest ? refused("guest", "Guests can't add people.")
      : space && !manager && !conversation.settings.membersMayAdd ? refused("managers", "Only the space's managers add people.") : allowed,
    addGuests: !space && !(group && conversation.allowsGuests) ? refused("noGuests", "Only a space or external group conversation that allows guests can have guests.")
      : !conversation.allowsGuests ? refused("spaceNoGuests", "This conversation doesn't allow guests. That is chosen when it is made.")
      : !guests.allowed ? refused("guestsOff", "Your organization doesn't let guests use Chat.")
      : space && policy.externalSpaces === "off" ? refused("externalSpacesOff", "Your organization does not allow spaces with external members.")
      : group && policy.externalMessaging === "off" ? refused("externalMessagingOff", "Your organization does not allow direct or group messages with external people.")
      : guest ? refused("guest", "Guests can't add people.")
      : guests.whoMayAdd === "none" ? refused("guestsNobody", "Your organization doesn't let anyone add guests.")
      : guests.whoMayAdd === "managers" ? onlyManagers("guestsManagers", "Only the space's managers add guests.") : allowed,
    removeMembers: ephemeral ? refused("ephemeral", "Nobody can be removed from an ephemeral conversation.")
      : own ? refused("self", "Your conversation with yourself has only you.")
      : direct ? refused("direct", "Nobody can be removed from a direct message.")
      : guest ? refused("guest", "Guests can't remove people.")
      : space ? onlyManagers("managers", "Only the space's managers remove people.") : allowed,
    rename: !space ? refused("notSpace", "Only a space has a name. Make the conversation a space to name it.")
      : guest ? refused("guest", "Guests can't rename a space.") : onlyManagers("managers", "Only the space's managers rename it."),
    changeSettings: !space ? refused("notSpace", "Only a space has settings.")
      : guest ? refused("guest", "Guests can't change a space's settings.") : onlyManagers("managers", "Only the space's managers change its settings."),
    mentionEveryone: ephemeral ? refused("ephemeral", "Ephemeral conversations are one-to-one plain text only.")
      : guest ? refused("guest", "Guests can't mention everyone.")
      : own ? refused("self", "Your conversation with yourself has only you.")
      : direct ? refused("direct", "A direct message has only the two of you.")
      : space && conversation.settings.everyone === "managers" && !manager ? refused("managers", "Only the space's managers mention everyone here.") : allowed,
    enableApps: ephemeral ? refused("ephemeral", "Apps and integrations aren't available in ephemeral conversations.")
      : guest ? refused("guest", "Guests can't add apps.")
      : policy.thirdPartyApps === "off" ? refused("thirdPartyAppsOff", "Your organization has turned off third-party Chat applications.")
      : space ? onlyManagers("managers", "Only the space's managers manage apps.") : allowed,
    startTask: ephemeral ? refused("ephemeral", "Agent tasks aren't available in ephemeral conversations.")
      : guest ? refused("guest", "Guests can't start agent tasks.")
      : refused("later", "Agent tasks from a thread come after the first release (CHAT-100)."),
    deleteSpace: !space ? refused("notSpace", "Only a space can be deleted.")
      : guest ? refused("guest", "Guests can't delete a space.") : onlyManagers("managers", "Only the space's managers delete it."),
    manageRoles: !space ? refused("notSpace", "Only a space has managers.")
      : guest ? refused("guest", "Guests can't change who manages a space.") : onlyManagers("managers", "Only the space's managers change roles."),
    leave: ephemeral ? refused("ephemeral", "Use End for both to end an ephemeral conversation.")
      : own ? refused("self", "Your conversation with yourself can't be left.")
      : direct ? refused("direct", "A direct message can't be left.") : allowed,
    // Not installed, calls are not offered at all; turned off by the organization, they are offered and refused with the reason (R8).
    call: blocked ?? (ephemeral ? refused("ephemeral", "Calls aren't available in ephemeral conversations.")
      : !calls ? refused("noCalls", "Calls are not installed here.")
      : own ? refused("self", "There is nobody else to call in your conversation with yourself.")
      : direct && policy.peerDeparted ? refused("departed", "Cannot start a call with a departed member.")
      : calls === true || calls.state === "ready" ? allowed : refused("callsOff", calls.reason ?? "Your organization has turned calls off.")),
    voiceMessage: blocked ?? (ephemeral ? refused("ephemeral", "Voice messages aren't available in ephemeral conversations.")
      : direct && policy.peerDeparted
        ? refused("departed", "Cannot send messages to a departed member.")
      : voiceMessages ? allowed : refused("voiceMessagesOff", "Your organization has turned voice messages off. An administrator turns them on in Admin › Apps › Chat.")),
    appointAgent: appointPermission(conversation, member, role, agents),
    shareFiles: blocked ?? shareFiles,
    toggleHistory,
    endEphemeral: ephemeral
      ? (ephemeralEnded ? refused("ephemeralEnded", "This ephemeral conversation has already ended.") : allowed)
      : refused("notEphemeral", "Only ephemeral conversations can be ended for both participants."),
    changeAvatar: (!space && !group)
      ? refused("notGroupOrSpace", "Only group conversations and spaces can have a custom cover.")
      : conversation.encrypted
        ? refused("encrypted", "Encrypted conversations don't support custom covers.")
      : guest
        ? refused("guest", "Guests can't change a conversation's cover.")
      : space
        ? (isAdmin || manager ? allowed : refused("managers", "Only space managers or organization administrators can change the cover."))
      : (isAdmin || Boolean(policy.isGroupManager) ? allowed : refused("groupManagers", "Only the group's manager or organization administrators can change the cover.")),
  };
}

/**
 * Effective manager of a group conversation without introducing a separate group role:
 * the creator while they remain an active non-guest member, otherwise the earliest
 * active non-guest member in join order (`added_at`, `user_id`).
 */
export function groupManagerOf(
  conversation: Pick<StoredConversation, "kind" | "createdBy">,
  orderedActiveMembers: readonly string[],
  roles: ReadonlyMap<string, WorkspaceRole>,
): string | undefined {
  if (conversation.kind !== "group") return undefined;
  const eligible = orderedActiveMembers.filter((user) => {
    const memberRole = roles.get(user);
    return memberRole !== undefined && memberRole !== "guest";
  });
  if (eligible.includes(conversation.createdBy)) return conversation.createdBy;
  return eligible[0];
}

/**
 * Whether the caller may appoint an agent to the conversation, change its settings or its mode (AGH-200, AGH-002,
 * HAT-73): a manager of a space. A group or direct conversation has no agent; an encrypted one has none either, since
 * the server reads nothing there for an agent (CHAT-084); a guest appoints none (CHAT-064). `agents` is whether an
 * agent can be appointed and run in the organization at all, with the reason when not (AGH-034).
 */
export function appointPermission(conversation: Pick<StoredConversation, "kind" | "encrypted">, member: Pick<StoredMember, "role">, role: WorkspaceRole | undefined, agents: false | Availability) {
  return conversation.kind !== "space" ? refused("notSpace", "Only a space has an agent. Direct messages and group conversations have none.")
    : conversation.encrypted ? refused("agentEncrypted", "An encrypted space has no agent: the workspace cannot read what is written here for one.")
    : role === "guest" ? refused("guest", "Guests can't appoint an agent or change what it does.")
    : member.role !== "manager" ? refused("managers", "Only the space's managers appoint its agent, change what it does or turn managed mode on.")
    : !agents ? refused("agentsNotInstalled", "Agents for spaces are not installed in this workspace.")
    : agents.state === "ready" ? allowed
    // Why no agent can run, as a name the page says in the reader's language: turned off, no model chosen, or not answering now.
    : refused(agents.state === "not_enabled" ? "agentsOff" : agents.state === "not_configured" ? "agentsNoModel" : "agentsUnavailable", agents.reason ?? "Agents for spaces are turned off in your organization.");
}

/** Whether a guest may be in this conversation at all (CHAT-062, CHT-BP-008): direct, ephemeral, self, or a space/group that allows guests. */
export const admitsGuests = (conversation: StoredConversation) =>
  conversation.kind === "direct" || conversation.kind === "ephemeral" || conversation.kind === "self" || ((conversation.kind === "space" || conversation.kind === "group") && conversation.allowsGuests);

/**
 * Why a new message notifies a member, or nothing (CHAT-032): direct and group messages, mentions, and replies in
 * threads they follow, unless they chose None or muted the conversation; with All, every message. The caller checks a candidate recipient's pause before publishing.
 */
export function notificationReason(input: {
  kind: StoredConversation["kind"]; notify: NotifyLevel; muted: boolean;
  mentioned: boolean; reply: boolean; following: boolean;
}): NotificationReason | undefined {
  if (input.muted || input.notify === "none") return undefined;
  if (input.mentioned) return "mention";
  if (input.kind !== "space") return "direct";
  if (input.reply && input.following) return "thread";
  if (input.notify === "all") return "all";
  return undefined;
}

/** The policy for someone being added: a guest's or a member's. */
export const policyFor = (history: { member: HistoryPolicy; guest: HistoryPolicy }, role: WorkspaceRole | undefined) => role === "guest" ? history.guest : history.member;

/** The key of a direct message: its two people in order. */
export const directKey = (left: string, right: string) => [left, right].sort().join("|");
/**
 * The key of a person's conversation with themselves, so that they have one. It starts with a separator no direct
 * message's key starts with (a direct key starts with a user id), so it is nobody's but theirs.
 */
export const selfKey = (user: string) => `\u001fself\u001f${user}`;
