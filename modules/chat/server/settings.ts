import {
  DEFAULT_HISTORY_OFF_EXPIRY_HOURS, DEFAULT_NOTIFICATION_PAUSE_MINUTES, DEFAULT_QUICK_REACTIONS, defaultEphemeralPolicy, forwardDestinationKey, forwardPolicySettings, forwardCopySettings, historyPolicy, SCREEN_RECORDING_SECONDS, SCREEN_RECORDING_SECONDS_LIMIT, VIDEO_MESSAGE_SECONDS, VOICE_MESSAGE_SECONDS,
  historyDefaults, historyToggleRoles, externalPolicies, fileSharingPolicies, thirdPartyAppsPolicies, messageTakeBackModes,
  type ChatPolicyView, type EphemeralPolicy, type ExternalPolicy, type FileSharingPolicy, type HistoryDefault, type HistoryMode, type HistoryPolicy,
  type HistoryToggleRole, type MessageEditDeletePolicy, type MessageTakeBackMode, type TakeBackPolicy, type ThirdPartyAppsPolicy,
} from "@open-workspace/chat-contracts";
import type { ServerConfigDefinition as ConfigDefinition } from "@open-workspace/server-core/config/values";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { Role } from "@open-workspace/core/access";
import type { MatrixSettings } from "./providers/matrix.ts";

/*
 * Chat's settings (CHAT-061, CHAT-004, CHAT-071, CHAT-015). The deployment sets them for every organization with
 * WORKSPACE_CHAT_…; an organization's administrators change theirs in Admin › Apps › Chat. Where the documents leave a
 * number open it takes Google Workspace's published default, named beside it.
 */

/** The models module's setting for the longest voice message (modules/models/server/voice-settings.ts). */
const VOICE_MESSAGE_SECONDS_KEY = "models.voice.messageMaxSeconds";
/** Identity's setting for grants without an end, which a space's appointment follows (AGP-032). */
const GRANT_UNTIL_REVOKED_KEY = "identity.grantUntilRevoked";
const organization = ["organization"] as const;
const policyScopes = ["organization", "department", "group"] as const;
const setting = (definition: Omit<ConfigDefinition, "version" | "scopes" | "effect"> & Partial<Pick<ConfigDefinition, "scopes" | "effect">>): ConfigDefinition =>
  ({ version: 1, scopes: [...organization], effect: "live", ...definition });

export type ChatProviderMode = "auto" | "builtin" | "matrix" | "none";
export type ActiveChatBackend = "builtin" | "matrix" | "none";

export const chatSettings: ConfigDefinition[] = [
  setting({ key: "chat.provider", type: "enum", options: ["auto", "builtin", "matrix", "none"], default: "auto", label: "Chat storage backend",
    description: "Where Chat keeps message content and voice recordings: auto (default) uses Matrix when chat.matrix.url is configured and otherwise uses the built-in workspace database (SQLite/PostgreSQL); builtin always uses the workspace database; matrix requires a Matrix homeserver (Tuwunel); none disables Chat for this organization (AT-20)." }),
  setting({ key: "chat.matrix.url", type: "url", label: "Optional Matrix homeserver",
    description: "Optional address of an organization's Matrix homeserver (Tuwunel), reachable from the workspace server only. Leave empty to use the built-in workspace Chat backend; when set together with chat.matrix.jwtKey, Matrix overrides built-in Chat for this organization." }),
  setting({ key: "chat.matrix.jwtKey", type: "secret", label: "Message server key",
    description: "The key the homeserver checks the workspace's logins with: its [global.jwt] key. People never sign in to the homeserver themselves." }),
  setting({ key: "chat.matrix.jwtIssuer", type: "string", default: "open-workspace", label: "Login issuer",
    description: "The issuer the homeserver expects in the workspace's logins ([global.jwt] issuer)." }),
  setting({ key: "chat.matrix.jwtAudience", type: "string", default: "open-workspace-chat", label: "Login audience",
    description: "The audience the homeserver expects in the workspace's logins ([global.jwt] audience)." }),
  setting({ key: "chat.guests.allowed", type: "boolean", default: true, narrows: true, label: "Guests in Chat",
    description: "Whether the organization's guests may use Chat at all. Turned off, every guest loses Chat at once and the members keep the conversations (CHAT-066). On by default, as Google Workspace's external chat is." }),
  setting({ key: "chat.guests.whoMayAdd", type: "enum", options: ["none", "managers", "members"], default: "members", label: "Who adds guests",
    description: "Who may add a guest to a space that allows guests: nobody, its managers, or any of its members (CHAT-061). Members by default, as in Google Chat's spaces." }),
  setting({ key: "chat.guests.domains", type: "list", default: [], label: "Guests' domains",
    description: "The addresses' domains guests may be added from, such as partner.example. Empty: any domain the organization admits guests from." }),
  setting({ key: "chat.guests.directMessages", type: "boolean", default: true, label: "Guests start direct messages",
    description: "Whether a guest may start a direct message with a member of the organization (CHAT-061)." }),
  setting({ key: "chat.guests.createSpaces", type: "boolean", default: false, label: "Guests make spaces",
    description: "Whether guests may make spaces of their own (CHAT-061). Off by default." }),
  setting({ key: "chat.guests.fileRole", type: "enum", options: ["viewer", "commenter", "editor"], default: "viewer", label: "Guests' role on shared files",
    description: "The highest role a guest gets on a file granted to a conversation they are in (CHAT-065). A grant to the conversation never gives a guest more." }),
  setting({ key: "chat.history.mode", type: "enum", options: ["none", "last", "all"], default: "all", label: "History for new members",
    description: "What someone added to a group conversation or a space may read of what was written before, unless the one adding chooses otherwise: nothing, the last messages, or all of it (CHAT-004). All by default, as Google Chat's spaces with history on." }),
  setting({ key: "chat.history.count", type: "integer", default: 50, minimum: 1, label: "Earlier messages offered",
    description: "How many earlier messages are offered when the last messages are chosen for a new member." }),
  setting({ key: "chat.history.maxCount", type: "integer", default: 1000, minimum: 0, narrows: true, label: "Most earlier messages",
    description: "The most earlier messages anyone may give a new member when choosing the last messages (CHAT-004, CAT-26). Google Chat has no such limit; 1,000 keeps a choice that pages in one sitting." }),
  setting({ key: "chat.history.locked", type: "boolean", default: false, label: "Lock history for new members",
    description: "Whether whoever adds people must give the history set here and may not choose (CHAT-004)." }),
  setting({ key: "chat.history.guestMode", type: "enum", options: ["none", "last", "all"], default: "none", label: "History for guests",
    description: "What a guest added to a space may read of what was written before (CHAT-064). Nothing by default." }),
  setting({ key: "chat.history.guestCount", type: "integer", default: 20, minimum: 1, label: "Earlier messages offered to guests",
    description: "How many earlier messages are offered when the last messages are chosen for a guest." }),
  setting({ key: "chat.history.guestMaxCount", type: "integer", default: 1000, minimum: 0, narrows: true, label: "Most earlier messages for guests",
    description: "The most earlier messages anyone may give a guest." }),
  setting({ key: "chat.history.guestLocked", type: "boolean", default: false, label: "Lock history for guests",
    description: "Whether whoever adds a guest must give the history set here for guests and may not choose (CAT-26)." }),
  setting({ key: "chat.retention.directDays", type: "integer", default: 0, minimum: 0, label: "Keep direct messages",
    description: "How many days messages of direct and group conversations are kept; 0 keeps them, Google Workspace's default (CHAT-071). Older ones are removed for everyone." }),
  setting({ key: "chat.retention.spaceDays", type: "integer", default: 0, minimum: 0, label: "Keep messages in spaces",
    description: "How many days messages of spaces are kept; 0 keeps them, Google Workspace's default (CHAT-071). Older ones are removed for everyone." }),
  setting({ key: "chat.messages.perMinute", type: "integer", default: 60, minimum: 1, narrows: true, label: "Messages a minute",
    description: "How many messages one person may send in a minute (CHAT-015): 60, the Google Chat API's limit of writes a minute in a space." }),
  setting({ key: forwardPolicySettings.scope, type: "enum", options: ["none", "groups", "all"], default: "all", label: "Conversations that may send outside",
    description: "Allow all sources, only groups and spaces explicitly bound to selected departments, or none." }),
  setting({ key: forwardPolicySettings.departments, type: "list", default: [], label: "Departments allowed to forward outside",
    description: "Organization group IDs whose explicitly associated Chat conversations may send outside in selected-departments mode. An empty list permits none." }),
  setting({ key: forwardPolicySettings.guests, type: "boolean", default: true, label: "Allow forwarding from conversations with guests",
    description: "When off, even a member cannot forward outside from a conversation with a current guest. Guests themselves can never forward outside." }),
  setting({ key: forwardPolicySettings.destinations, type: "list", default: ["*"], label: "Outside destinations by source conversation",
    description: "Permit configured source and target ID pairs, each a JSON array of two strings. An empty list permits none. An asterisk permits any configured target admitted by its audience policy." }),
  setting({ key: forwardCopySettings.targets, type: "list", default: [], label: "Outside targets allowed to receive file copies",
    description: "List allowed workspace target ids, or * for all configured targets. An empty list keeps files as protected Drive links." }),
  setting({ key: forwardCopySettings.maxBytes, type: "integer", default: 0, minimum: 0, label: "Largest forwarded file copy in bytes",
    description: "Set a positive byte limit to allow file copies for the organization's selected targets. Zero keeps files as links." }),
  setting({ key: "chat.voiceMessages", type: "boolean", default: true, narrows: true, label: "Voice messages",
    description: "Whether people may send voice messages: a recording kept with its message, with its transcript as the message's text where a speech model is chosen for the use chat.voiceMessage (VOI-033). Apart from the composer's voice input, which is the switch of the use chat.voice in Admin › Apps › AI models. On by default, as in Google Chat." }),
  // Captures from the composer (CHAT-163, CHAT-168, CHAT-169). Each is the composer's own offer: what it makes is an
  // ordinary file in the sender's Drive, under the file-sharing policy like any upload.
  setting({ key: "chat.screenshots.enabled", scopes: [...policyScopes], type: "boolean", default: true, narrows: true, label: "Screenshots from the composer",
    description: "Whether the composer offers Screenshot: a person picks a tab, a window or a screen, crops and marks one picture of it, and adds it to their message (CHAT-163). The picture is a file in the sender's Drive like a pasted one. On by default. Google Chat has no such button; this follows the chat tools people here know." }),
  setting({ key: "chat.screenRecording.enabled", scopes: [...policyScopes], type: "boolean", default: true, narrows: true, label: "Screen recordings from the composer",
    description: "Whether the composer offers Screen recording: a person records a tab, a window or a screen, with their voice if they choose, and adds the video to their message (CHAT-168). It is never offered while the person is in a call, where the meeting's own recording tells everyone. On by default." }),
  setting({ key: "chat.screenRecording.maxSeconds", scopes: [...policyScopes], type: "integer", default: SCREEN_RECORDING_SECONDS, minimum: 10, maximum: SCREEN_RECORDING_SECONDS_LIMIT, label: "Longest screen recording (seconds)",
    description: "The longest screen recording the composer makes, in seconds (10 to 1800). The default of 180 is Google Chat's three minutes for a recorded message; the upper bound is the 30 minutes of Google Vids' screen recorder (CHAT-169)." }),
  // Video messages (CHAT-166), as Google Chat records them: from the record menu, the sender's camera, up to three minutes.
  setting({ key: "chat.videoMessages.enabled", scopes: [...policyScopes], type: "boolean", default: true, narrows: true, label: "Video messages",
    description: "Whether the composer's record menu offers Video message: a person records their camera and microphone, watches it, records it again or sends it (CHAT-166). The video is a file in the sender's Drive like any upload. On by default, as in Google Chat." }),
  setting({ key: "chat.videoMessage.maxSeconds", scopes: [...policyScopes], type: "integer", default: VIDEO_MESSAGE_SECONDS, minimum: 10, maximum: VIDEO_MESSAGE_SECONDS, label: "Longest video message (seconds)",
    description: "The longest video message, in seconds (10 to 180). The default and the most is Google Chat's three minutes (CHAT-166)." }),
  setting({ key: "chat.agents.allowed", type: "boolean", default: true, narrows: true, label: "Agents for spaces",
    description: "Whether a space's managers may appoint an agent to it: their own Workspace Agent, or the organization's where its administrators gave it the space (AGH-200). Turned off, nothing can be appointed; an agent already appointed is stopped by its managers or an administrator." }),
  setting({ key: "chat.agents.managedMode", type: "boolean", default: true, narrows: true, label: "Managed mode for space agents",
    description: "Whether a space's managers may turn managed mode on, in which the space's agent also answers and does its duties without being mentioned (AGH-202). Off: an agent acts only when a member mentions it." }),
  setting({ key: "chat.agents.waitSeconds", type: "integer", default: 120, minimum: 0, label: "Wait before a space agent answers by itself",
    description: "How long a space's agent in managed mode leaves people to answer a question before it answers, in seconds (AGH-212). Reasoned: Google publishes no figure." }),
  setting({ key: "chat.agents.perHour", type: "integer", default: 6, minimum: 0, narrows: true, label: "Unprompted messages of a space agent in an hour",
    description: "The most messages a space's agent posts in one space in an hour without being mentioned (AGH-032). Past it the agent stays quiet and its appointer and the managers are told." }),
  setting({ key: "chat.agents.perDay", type: "integer", default: 30, minimum: 0, narrows: true, label: "Unprompted messages of a space agent in a day",
    description: "The most messages a space's agent posts in one space in a day without being mentioned (AGH-032)." }),
  setting({ key: "chat.agents.perThread", type: "integer", default: 1, minimum: 0, narrows: true, label: "Unprompted replies of a space agent in a thread",
    description: "How many times a space's agent replies unprompted in one thread before a person writes there again (AGH-212)." }),
  setting({ key: "chat.agents.digestTime", type: "string", default: "09:00", label: "When a space agent's digest is made",
    description: "The local time, as HH:MM in the organization's time zone, at which a space's daily or weekly digest is made (AGH-241). Reasoned: Google publishes no figure." }),
  setting({ key: "chat.agents.digestWeekday", type: "integer", default: 1, minimum: 1, maximum: 7, label: "The day of a space agent's weekly digest",
    description: "The day of the week a weekly digest is made, 1 for Monday to 7 for Sunday: the first working day of the week by default (AGH-241)." }),
  setting({ key: "chat.agents.quietDays", type: "integer", default: 3, minimum: 1, label: "Days before a quiet thread is taken as closed",
    description: "How many days without a reply close a long thread, so that a space's agent in managed mode posts its conclusion (AGH-242). Reasoned: Google publishes no figure." }),
  setting({ key: "chat.agents.quietReplies", type: "integer", default: 10, minimum: 1, label: "Replies before a quiet thread is taken as closed",
    description: "How many replies a thread needs before going quiet closes it (AGH-242)." }),
  setting({ key: "chat.agents.todoWeeklyTime", type: "string", default: "09:00", label: "When a space agent's weekly to-do list is posted",
    description: "The local time, as HH:MM in the organization's time zone, at which a space agent posts the weekly list of open items (AGH-233)." }),
  setting({ key: "chat.agents.todoWeeklyWeekday", type: "integer", default: 1, minimum: 1, maximum: 7, label: "The day of a space agent's weekly to-do list",
    description: "The day of the week the weekly open-items list is posted, 1 for Monday to 7 for Sunday: the first working day by default (AGH-233)." }),
  setting({ key: "chat.agents.todoDueDayTime", type: "string", default: "09:00", label: "When a due-date to-do reminder is sent",
    description: "The local time, as HH:MM in the organization's time zone, at which a date-only space to-do is reminded on the day it is due (AGH-232)." }),
  setting({ key: "chat.agents.welcomeBatchSeconds", type: "integer", default: 600, minimum: 0, label: "Joins welcomed together by a space agent",
    description: "Members who join a space within this many seconds are welcomed in one message with the space's rules: 600 (10 minutes) by default (AGH-220). Reasoned: Google publishes no figure." }),
  setting({ key: "chat.agents.inactiveDays", type: "integer", default: 90, minimum: 1, label: "Days before a space member is counted inactive",
    description: "How many days without reading or posting before a space's agent proposes a member to the managers for review: 90 days by default (AGH-226). The agent removes nobody." }),
  setting({ key: "chat.notifications.text", type: "boolean", default: true, label: "Text in notifications",
    description: "Whether a notification shows the message's text, or only who wrote where (CHAT-033). Push to phones carries no text either way until K3 says otherwise." }),
  // BP33: organization & department-scopable Chat policies (CHT-BP-001 to CHT-BP-010; BP57 ROL-BP-004).
  setting({ key: "chat.readReceipts", retainResetVersion: true, type: "enum", options: ["personal", "on", "off"], default: "personal", label: "Read receipts",
    description: "Let each person choose whether to share read receipts, or require them on or off for the organization." }),
  setting({ key: "chat.historyDefault", scopes: [...policyScopes], type: "enum", options: [...historyDefaults], default: "on", label: "Default conversation history",
    description: "Whether history is turned on or off by default for new Chat spaces and conversations (CHT-BP-001)." }),
  setting({ key: "chat.historyDefaultLocked", scopes: [...policyScopes], type: "boolean", default: false, label: "Lock conversation history setting",
    description: "When on, members and space managers cannot change whether history is on or off on individual conversations (CHT-BP-001, CHT-BP-002)." }),
  setting({ key: "chat.historyToggleAllowedBy", scopes: [...policyScopes], type: "enum", options: [...historyToggleRoles], default: "participants", label: "Who may change conversation history",
    description: "Controls who may turn per-conversation history on or off when chat.historyDefaultLocked is off: participants (space managers in spaces, any non-guest participant in direct or group conversations, or organization administrators), managers (space managers or organization administrators), or admins (organization administrators only; CHAT-157)." }),
  setting({ key: "chat.historyOffExpiryHours", scopes: [...policyScopes], type: "integer", default: DEFAULT_HISTORY_OFF_EXPIRY_HOURS, minimum: 1, maximum: 168, label: "History-off message expiry (hours)",
    description: "Hours after sending before ordinary messages accepted while conversation history is off expire automatically (1 to 168; default 24 hours per Google Chat history, https://support.google.com/chat/answer/7664687?hl=en; CHAT-157)." }),
  setting({ key: "chat.messageExpiryDays", scopes: [...policyScopes], type: "integer", default: 0, minimum: 0, label: "Expire organization messages automatically (days)",
    description: "Days after which organization Chat messages expire automatically through the retention port; 0 disables automatic expiry. Active legal holds and keep rules always preserve messages (CHT-BP-003)." }),
  setting({ key: "chat.emojiUploads", scopes: [...organization], type: "boolean", default: false, label: "Allow member emoji uploads",
    description: "Members can submit custom Chat emoji for this organization. Administrators can always upload." }),
  setting({ key: "chat.emojiReview", scopes: [...organization], type: "boolean", default: true, label: "Review member emoji uploads",
    description: "Require administrator approval before new member uploads can be used in messages and reactions." }),
  setting({ key: "chat.autoAcceptInvitations", scopes: [...policyScopes], type: "boolean", default: true, label: "Accept invitations automatically",
    description: "When on, internal organization members invited to Chat conversations join automatically. When off, invitations wait in a pending queue until explicitly accepted or declined (CHT-BP-004)." }),
  setting({ key: "chat.externalMessaging", scopes: [...policyScopes], type: "enum", options: [...externalPolicies], default: "anyone", narrows: true, label: "External messaging policy",
    description: "Controls direct and group messages with external guests: off blocks all external messaging, trusted_domains allows only guests from trusted partner domains, anyone allows any admitted guest (CHT-BP-006, CHT-BP-008)." }),
  setting({ key: "chat.externalSpaces", scopes: [...policyScopes], type: "enum", options: [...externalPolicies], default: "anyone", narrows: true, label: "External spaces policy",
    description: "Controls spaces with external members: off blocks external spaces, trusted_domains allows only guests from trusted partner domains, anyone allows any admitted guest (CHT-BP-007)." }),
  setting({ key: "chat.fileSharing", scopes: [...policyScopes], type: "enum", options: [...fileSharingPolicies], default: "all", narrows: true, label: "File sharing in conversations",
    description: "Controls attaching, uploading and granting Drive files in Chat conversations: all allows everywhere, internal_only blocks external conversations, off disables file sharing in Chat (CHT-BP-009)." }),
  setting({ key: "chat.externalFileSharing", scopes: [...policyScopes], type: "boolean", default: true, narrows: true, label: "Allow file sharing in external conversations",
    description: "When off, files cannot be attached, uploaded or granted in Chat conversations that include external members or allow guests (CHT-BP-009)." }),
  setting({ key: "chat.thirdPartyApps", scopes: [...policyScopes], type: "enum", options: [...thirdPartyAppsPolicies], default: "allowed", narrows: true, label: "Third-party Chat applications",
    description: "Controls third-party Chat apps and connectors in spaces and conversations: allowed permits approved apps (respecting identity.appAccess), trusted_only permits only administrator-trusted apps, off disables third-party Chat apps (CHT-BP-010)." }),
  setting({ key: "chat.thirdPartyApps.allowlist", scopes: [...policyScopes], type: "list", default: [], label: "Trusted third-party Chat apps",
    description: "Connector and third-party app ids explicitly trusted for Chat when chat.thirdPartyApps is trusted_only (CHT-BP-010)." }),
  // CHAT-112: organization-wide message take-back / recall policy.
  setting({ key: "chat.messageTakeBack", scopes: [...organization], type: "enum", options: [...messageTakeBackModes], default: "remove", label: "Message take-back mode",
    description: "How authors take back their messages: remove (default, Google Chat) removes without a time limit, or recall (time-limited with a visible recall notice; CHAT-112)." }),
  setting({ key: "chat.recallWindowMinutes", scopes: [...organization], type: "integer", default: 1440, minimum: 2, maximum: 10080, label: "Recall time limit (minutes)",
    description: "How many minutes after sending an author may recall a message when message take-back is set to recall (2 to 10080, default 1440 for 24 hours; CHAT-112)." }),
  setting({ key: "chat.recallReedit", scopes: [...organization], type: "boolean", default: true, label: "Allow re-editing recalled messages",
    description: "Whether an author may restore recalled text into the composer for a brief window after recalling a text message (CHAT-112, CHAT-114)." }),
  setting({ key: "chat.recallReeditMinutes", scopes: [...organization], type: "integer", default: 5, minimum: 1, maximum: 60, label: "Re-edit window after recall (minutes)",
    description: "How many minutes after recalling a message the author's client offers to re-edit its text (1 to 60, default 5; CHAT-112)." }),
  // CHAT-156: independent admin edit and delete switches and age windows for authors' own ordinary messages.
  setting({ key: "chat.messageEditEnabled", scopes: [...organization], type: "boolean", default: true, label: "Allow authors to edit messages",
    description: "Whether authors may edit their own ordinary messages after sending (default true; CHAT-156)." }),
  setting({ key: "chat.messageEditWindowMinutes", scopes: [...organization], type: "integer", default: 0, minimum: 0, maximum: 10080, label: "Message edit window (minutes)",
    description: "How many minutes after sending an author may edit their own ordinary message; 0 means unlimited, up to 10080 (7 days; CHAT-156)." }),
  setting({ key: "chat.messageDeleteEnabled", scopes: [...organization], type: "boolean", default: true, label: "Allow authors to delete messages",
    description: "Whether authors may delete or remove their own ordinary messages after sending (default true). Space managers and administrators keep window-free moderation (CHAT-156)." }),
  setting({ key: "chat.messageDeleteWindowMinutes", scopes: [...organization], type: "integer", default: 0, minimum: 0, maximum: 10080, label: "Message delete window (minutes)",
    description: "How many minutes after sending an author may delete or remove their own ordinary message; 0 means unlimited, up to 10080 (7 days). Space managers and administrators keep window-free moderation (CHAT-156)." }),
  // CHAT-158: 1:1 ephemeral plain-text conversation policy (ships default-off).
  setting({ key: "chat.ephemeral.enabled", scopes: [...organization], type: "boolean", default: defaultEphemeralPolicy.enabled, label: "Ephemeral conversations",
    description: "Whether people may start distinct one-to-one ephemeral plain-text conversations alongside ordinary direct messages. Ships off by default (CHAT-158)." }),
  setting({ key: "chat.ephemeral.minReadSeconds", scopes: [...organization], type: "integer", default: defaultEphemeralPolicy.minReadSeconds, minimum: 5, maximum: 604_800, label: "Shortest ephemeral read timer (seconds)",
    description: "Minimum read-triggered self-destruct duration in seconds allowed for ephemeral conversations (5 to 604800, default 5; CHAT-158)." }),
  setting({ key: "chat.ephemeral.maxReadSeconds", scopes: [...organization], type: "integer", default: defaultEphemeralPolicy.maxReadSeconds, minimum: 5, maximum: 2_592_000, label: "Longest ephemeral read timer (seconds)",
    description: "Maximum read-triggered self-destruct duration in seconds allowed for ephemeral conversations (5 to 2592000, default 604800 / 7 days; CHAT-158)." }),
  setting({ key: "chat.ephemeral.defaultReadSeconds", scopes: [...organization], type: "integer", default: defaultEphemeralPolicy.defaultReadSeconds, minimum: 5, maximum: 2_592_000, label: "Default ephemeral read timer (seconds)",
    description: "Default read-triggered self-destruct duration in seconds offered when starting an ephemeral conversation (5 to 2592000, default 30; CHAT-158)." }),
  setting({ key: "chat.ephemeral.minUnreadSeconds", scopes: [...organization], type: "integer", default: defaultEphemeralPolicy.minUnreadSeconds, minimum: 60, maximum: 2_592_000, label: "Shortest ephemeral unread lifetime (seconds)",
    description: "Minimum unread message lifetime in seconds allowed for ephemeral conversations (60 to 2592000, default 300 / 5 minutes; CHAT-158)." }),
  setting({ key: "chat.ephemeral.maxUnreadSeconds", scopes: [...organization], type: "integer", default: defaultEphemeralPolicy.maxUnreadSeconds, minimum: 60, maximum: 2_592_000, label: "Longest ephemeral unread lifetime (seconds)",
    description: "Maximum unread message lifetime in seconds allowed for ephemeral conversations (60 to 2592000, default 604800 / 7 days; CHAT-158)." }),
  setting({ key: "chat.ephemeral.defaultUnreadSeconds", scopes: [...organization], type: "integer", default: defaultEphemeralPolicy.defaultUnreadSeconds, minimum: 60, maximum: 2_592_000, label: "Default ephemeral unread lifetime (seconds)",
    description: "Default unread message lifetime in seconds offered when starting an ephemeral conversation (60 to 2592000, default 86400 / 24 hours; CHAT-158)." }),
  // LK3 & LK4: workspace link cards and outside https link preview settings (CHAT-130 to CHAT-133).
  setting({ key: "chat.linkCards.workspace", scopes: [...policyScopes], type: "boolean", default: true, label: "Workspace link cards",
    description: "Whether recognized links to workspace files and resources render as permission-checked cards in Chat (CHAT-130, CHAT-132)." }),
  setting({ key: "chat.linkPreviews.outside", scopes: [...policyScopes], type: "boolean", default: true, narrows: true, label: "Outside link previews",
    description: "Whether outside https links fetch a server-side preview card for the sender, with images stored in workspace blob storage so readers never contact outside sites (CHAT-131, CHAT-132)." }),
  setting({ key: "chat.linkPreviews.withGuests", scopes: [...policyScopes], type: "boolean", default: true, narrows: true, label: "Outside link previews in conversations with guests",
    description: "When off, outside link previews are disabled in Chat conversations that include guests or external members (CHAT-132)." }),
  setting({ key: "chat.linkPreviews.blockedDomains", scopes: [...policyScopes], type: "list", default: [], label: "Blocked domains for link previews",
    description: "Domains (and their subdomains) that Chat will never fetch for outside link previews (CHAT-132)." }),
  setting({ key: "chat.linkPreviews.allowedDomains", scopes: [...policyScopes], type: "list", default: [], label: "Allowed domains for link previews",
    description: "Optional allowlist of domains permitted for outside link previews; leave empty to allow any non-blocked public https domain (CHAT-132)." }),
  setting({ key: "chat.linkPreviews.cacheMinutes", scopes: [...policyScopes], type: "integer", default: 60, minimum: 0, maximum: 10080, label: "Link preview cache lifetime (minutes)",
    description: "How many minutes each organization caches fetched outside link previews; 0 disables caching (default 60; CHAT-132)." }),
  setting({ key: "chat.linkPreviews.personal", scopes: ["user"], type: "boolean", default: true, label: "Preview outside links I send",
    description: "Personal preference: when off, outside https links you send stay plain links without preview cards (CHAT-132)." }),
  // CHAT-139: per-person most recently used quick reactions, synced across devices via user-scoped settings.
  setting({ key: "chat.notificationPauseMinutes", type: "list", default: DEFAULT_NOTIFICATION_PAUSE_MINUTES.map(String), label: "Conversation notification pause durations",
    description: "Duration options in minutes for pausing notifications in one conversation." }),
  setting({ key: "chat.quickReactions", scopes: ["user"], type: "list", default: [...DEFAULT_QUICK_REACTIONS], label: "Quick reactions",
    description: "The caller's three most recently used emoji shown on the message hover bar, filled with defaults until three have been used (CHAT-139)." }),
];

/** How a module reads a setting for an organization, department or user. */
export interface SettingsReader {
  value<T extends ConfigValue>(key: string, at: { organization: string; department?: string; user?: string }): Promise<T | undefined>;
  secret(key: string, at: { organization: string }): Promise<string | undefined>;
  resolve?(key: string, at?: { organization: string; department?: string; user?: string }): Promise<{ locked?: unknown } | undefined>;
}

const defaults = new Map(chatSettings.map((definition) => [definition.key, definition.default]));

export function chatSettingsOf(reader: SettingsReader) {
  const value = async <T extends ConfigValue>(workspace: string, key: string) =>
    (await reader.value<T>(key, { organization: workspace })) ?? defaults.get(key) as T;
  const guestsAllowed = (workspace: string) => value<boolean>(workspace, "chat.guests.allowed");
  async function backend(workspace: string): Promise<ActiveChatBackend> {
    const mode = await value<ChatProviderMode>(workspace, "chat.provider");
    if (mode === "none" || mode === "builtin" || mode === "matrix") return mode;
    const url = await value<string>(workspace, "chat.matrix.url");
    return url ? "matrix" : "builtin";
  }
  async function credentials(workspace: string) {
    const url = await value<string>(workspace, "chat.matrix.url");
    if (!url) return undefined;
    const jwtKey = await reader.secret("chat.matrix.jwtKey", { organization: workspace });
    return jwtKey ? { url: url.replace(/\/+$/, ""), jwtKey } : undefined;
  }
  async function emojiPolicy(workspace: string) {
    const [emojiUploads, emojiReview] = await Promise.all([
      value<boolean>(workspace, "chat.emojiUploads"), value<boolean>(workspace, "chat.emojiReview"),
    ]);
    return { emojiUploads, emojiReview };
  }
  return {
    value, guestsAllowed, backend, emojiPolicy,
    async notificationPauseMinutes(workspace: string) {
      const configured = await value<string[]>(workspace, "chat.notificationPauseMinutes");
      const minutes = configured.map(Number).filter(n => Number.isSafeInteger(n) && n > 0 && Number.isFinite(new Date(Date.now() + n * 60_000).getTime()));
      return minutes.length ? [...new Set(minutes)] : [...DEFAULT_NOTIFICATION_PAUSE_MINUTES];
    },
    async outsidePolicy(workspace: string, conversation: string) {
      const scope = await value<string>(workspace, forwardPolicySettings.scope);
      const destinations = await value<string[]>(workspace, forwardPolicySettings.destinations);
      return { scope, departments: scope === "groups" ? await value<string[]>(workspace, forwardPolicySettings.departments) : [],
        permits: (target: string) => destinations.includes("*") || destinations.includes(forwardDestinationKey(conversation, target)),
        guests: await value<boolean>(workspace, forwardPolicySettings.guests) };
    },
    async copyAllowed(workspace: string, target: string, size: number) {
      const targets = await value<string[]>(workspace, forwardCopySettings.targets);
      const maximum = await value<number>(workspace, forwardCopySettings.maxBytes);
      return maximum > 0 && size <= maximum && (targets.includes("*") || targets.includes(target));
    },
    configured: async (workspace: string) => {
      const active = await backend(workspace);
      if (active === "builtin") return true;
      if (active === "none") return false;
      return Boolean(await credentials(workspace));
    },
    async matrix(workspace: string): Promise<MatrixSettings | undefined> {
      if ((await backend(workspace)) !== "matrix") return undefined;
      const connection = await credentials(workspace);
      if (!connection) return undefined;
      return { ...connection, issuer: await value<string>(workspace, "chat.matrix.jwtIssuer"), audience: await value<string>(workspace, "chat.matrix.jwtAudience") };
    },
    async guests(workspace: string) {
      return {
        allowed: await guestsAllowed(workspace),
        whoMayAdd: await value<"none" | "managers" | "members">(workspace, "chat.guests.whoMayAdd"),
        domains: (await value<string[]>(workspace, "chat.guests.domains")).map((domain) => domain.trim().toLowerCase()).filter(Boolean),
        directMessages: await value<boolean>(workspace, "chat.guests.directMessages"),
        createSpaces: await value<boolean>(workspace, "chat.guests.createSpaces"),
        fileRole: await value<Role>(workspace, "chat.guests.fileRole"),
      };
    },
    async history(workspace: string): Promise<{ member: HistoryPolicy; guest: HistoryPolicy }> {
      return {
        member: historyPolicy({
          mode: await value<HistoryMode>(workspace, "chat.history.mode"), count: await value<number>(workspace, "chat.history.count"),
          maxCount: await value<number>(workspace, "chat.history.maxCount"), locked: await value<boolean>(workspace, "chat.history.locked"),
        }),
        guest: historyPolicy({
          mode: await value<HistoryMode>(workspace, "chat.history.guestMode"), count: await value<number>(workspace, "chat.history.guestCount"),
          maxCount: await value<number>(workspace, "chat.history.guestMaxCount"), locked: await value<boolean>(workspace, "chat.history.guestLocked"),
        }),
      };
    },
    async retention(workspace: string) {
      return {
        directDays: await value<number>(workspace, "chat.retention.directDays"),
        spaceDays: await value<number>(workspace, "chat.retention.spaceDays"),
        messageExpiryDays: await value<number>(workspace, "chat.messageExpiryDays"),
      };
    },
    async takeBack(workspace: string): Promise<TakeBackPolicy> {
      const [mode, windowMinutes, reedit, reeditMinutes] = await Promise.all([
        value<MessageTakeBackMode>(workspace, "chat.messageTakeBack"),
        value<number>(workspace, "chat.recallWindowMinutes"),
        value<boolean>(workspace, "chat.recallReedit"),
        value<number>(workspace, "chat.recallReeditMinutes"),
      ]);
      return { mode, windowMinutes, reedit, reeditMinutes };
    },
    async messageWindows(workspace: string): Promise<MessageEditDeletePolicy> {
      const [editEnabled, editWindowMinutes, deleteEnabled, deleteWindowMinutes] = await Promise.all([
        value<boolean>(workspace, "chat.messageEditEnabled"),
        value<number>(workspace, "chat.messageEditWindowMinutes"),
        value<boolean>(workspace, "chat.messageDeleteEnabled"),
        value<number>(workspace, "chat.messageDeleteWindowMinutes"),
      ]);
      return { editEnabled, editWindowMinutes, deleteEnabled, deleteWindowMinutes };
    },
    async ephemeral(workspace: string): Promise<EphemeralPolicy> {
      const [
        enabled, minReadSeconds, maxReadSeconds, defaultReadSeconds,
        minUnreadSeconds, maxUnreadSeconds, defaultUnreadSeconds,
      ] = await Promise.all([
        value<boolean>(workspace, "chat.ephemeral.enabled"),
        value<number>(workspace, "chat.ephemeral.minReadSeconds"),
        value<number>(workspace, "chat.ephemeral.maxReadSeconds"),
        value<number>(workspace, "chat.ephemeral.defaultReadSeconds"),
        value<number>(workspace, "chat.ephemeral.minUnreadSeconds"),
        value<number>(workspace, "chat.ephemeral.maxUnreadSeconds"),
        value<number>(workspace, "chat.ephemeral.defaultUnreadSeconds"),
      ]);
      return {
        enabled: Boolean(enabled),
        minReadSeconds,
        maxReadSeconds,
        defaultReadSeconds,
        minUnreadSeconds,
        maxUnreadSeconds,
        defaultUnreadSeconds,
      };
    },
    async permissionPolicies(workspace: string) {
      const place = { organization: workspace };
      const [
        externalMessaging, externalSpaces, fileSharing, externalFileSharing, thirdPartyApps,
        historyDefaultLockedSetting, historyEffective, historyToggleAllowedBy, ephemeralEnabled,
      ] = await Promise.all([
        value<ExternalPolicy>(workspace, "chat.externalMessaging"),
        value<ExternalPolicy>(workspace, "chat.externalSpaces"),
        value<FileSharingPolicy>(workspace, "chat.fileSharing"),
        value<boolean>(workspace, "chat.externalFileSharing"),
        value<ThirdPartyAppsPolicy>(workspace, "chat.thirdPartyApps"),
        value<boolean>(workspace, "chat.historyDefaultLocked"),
        reader.resolve ? reader.resolve("chat.historyDefault", place).catch(() => undefined) : Promise.resolve(undefined),
        value<HistoryToggleRole>(workspace, "chat.historyToggleAllowedBy"),
        value<boolean>(workspace, "chat.ephemeral.enabled"),
      ]);
      return {
        externalMessaging,
        externalSpaces,
        fileSharing,
        externalFileSharing,
        thirdPartyApps,
        historyDefaultLocked: Boolean(historyDefaultLockedSetting || historyEffective?.locked),
        historyToggleAllowedBy,
        ephemeralEnabled: Boolean(ephemeralEnabled),
      };
    },
    async policies(workspace: string, departmentId?: string): Promise<ChatPolicyView> {
      const place = departmentId ? { organization: workspace, department: departmentId } : { organization: workspace };
      const atValue = async <T extends ConfigValue>(key: string) =>
        (await reader.value<T>(key, place)) ?? defaults.get(key) as T;
      const [
        historyDefault, historyDefaultLockedSetting, historyEffective, historyToggleAllowedBy, historyOffExpiryHours, messageExpiryDays, autoAcceptInvitations, emoji,
        externalMessaging, externalSpaces, fileSharing, externalFileSharing, thirdPartyApps, thirdPartyAppsAllowlist,
        trustedDomainsOnly, identityAppAccess, messageTakeBack, recallWindowMinutes, recallReedit, recallReeditMinutes,
        messageEditEnabled, messageEditWindowMinutes, messageDeleteEnabled, messageDeleteWindowMinutes,
        ephemeralEnabled, ephemeralMinReadSeconds, ephemeralMaxReadSeconds, ephemeralDefaultReadSeconds,
        ephemeralMinUnreadSeconds, ephemeralMaxUnreadSeconds, ephemeralDefaultUnreadSeconds,
        readReceipts, linkCardsWorkspace, outsideLinkPreviews, outsideLinkPreviewsWithGuests, linkPreviewBlockedDomains, linkPreviewAllowedDomains, linkPreviewCacheMinutes,
      ] = await Promise.all([
        atValue<HistoryDefault>("chat.historyDefault"),
        atValue<boolean>("chat.historyDefaultLocked"),
        reader.resolve ? reader.resolve("chat.historyDefault", place).catch(() => undefined) : Promise.resolve(undefined),
        atValue<HistoryToggleRole>("chat.historyToggleAllowedBy"),
        atValue<number>("chat.historyOffExpiryHours"),
        atValue<number>("chat.messageExpiryDays"),
        atValue<boolean>("chat.autoAcceptInvitations"), emojiPolicy(workspace),
        atValue<ExternalPolicy>("chat.externalMessaging"),
        atValue<ExternalPolicy>("chat.externalSpaces"),
        atValue<FileSharingPolicy>("chat.fileSharing"),
        atValue<boolean>("chat.externalFileSharing"),
        atValue<ThirdPartyAppsPolicy>("chat.thirdPartyApps"),
        atValue<string[]>("chat.thirdPartyApps.allowlist"),
        reader.value<boolean>("organization.trustedDomainsOnly", { organization: workspace }).catch(() => undefined),
        reader.value<string>("identity.appAccess", { organization: workspace }).catch(() => undefined),
        value<MessageTakeBackMode>(workspace, "chat.messageTakeBack"),
        value<number>(workspace, "chat.recallWindowMinutes"),
        value<boolean>(workspace, "chat.recallReedit"),
        value<number>(workspace, "chat.recallReeditMinutes"),
        value<boolean>(workspace, "chat.messageEditEnabled"),
        value<number>(workspace, "chat.messageEditWindowMinutes"),
        value<boolean>(workspace, "chat.messageDeleteEnabled"),
        value<number>(workspace, "chat.messageDeleteWindowMinutes"),
        value<boolean>(workspace, "chat.ephemeral.enabled"),
        value<number>(workspace, "chat.ephemeral.minReadSeconds"),
        value<number>(workspace, "chat.ephemeral.maxReadSeconds"),
        value<number>(workspace, "chat.ephemeral.defaultReadSeconds"),
        value<number>(workspace, "chat.ephemeral.minUnreadSeconds"),
        value<number>(workspace, "chat.ephemeral.maxUnreadSeconds"),
        value<number>(workspace, "chat.ephemeral.defaultUnreadSeconds"),
        value<"personal" | "on" | "off">(workspace, "chat.readReceipts"),
        atValue<boolean>("chat.linkCards.workspace"),
        atValue<boolean>("chat.linkPreviews.outside"),
        atValue<boolean>("chat.linkPreviews.withGuests"),
        atValue<string[]>("chat.linkPreviews.blockedDomains"),
        atValue<string[]>("chat.linkPreviews.allowedDomains"),
        atValue<number>("chat.linkPreviews.cacheMinutes"),
      ]);
      const cleanDomains = (entries: unknown): string[] => (Array.isArray(entries) ? entries : typeof entries === "string" ? entries.split(/[,\n\s]+/) : [])
        .map((entry) => String(entry).trim().toLowerCase())
        .filter(Boolean);
      return {
        historyDefault,
        historyDefaultLocked: Boolean(historyDefaultLockedSetting || historyEffective?.locked),
        historyToggleAllowedBy,
        historyOffExpiryHours,
        messageExpiryDays,
        autoAcceptInvitations,
        ...emoji,
        externalMessaging,
        externalSpaces,
        fileSharing,
        externalFileSharing,
        thirdPartyApps,
        thirdPartyAppsAllowlist: (thirdPartyAppsAllowlist ?? []).map((entry) => entry.trim()).filter(Boolean),
        trustedDomainsOnly: Boolean(trustedDomainsOnly),
        identityAppAccess: identityAppAccess === "trusted" ? "trusted" : "any",
        messageTakeBack,
        recallWindowMinutes,
        recallReedit,
        recallReeditMinutes,
        messageEditEnabled,
        messageEditWindowMinutes,
        messageDeleteEnabled,
        messageDeleteWindowMinutes,
        ephemeral: {
          enabled: Boolean(ephemeralEnabled),
          minReadSeconds: ephemeralMinReadSeconds,
          maxReadSeconds: ephemeralMaxReadSeconds,
          defaultReadSeconds: ephemeralDefaultReadSeconds,
          minUnreadSeconds: ephemeralMinUnreadSeconds,
          maxUnreadSeconds: ephemeralMaxUnreadSeconds,
          defaultUnreadSeconds: ephemeralDefaultUnreadSeconds,
        },
        linkCardsWorkspace: linkCardsWorkspace !== false,
        readReceipts,
        outsideLinkPreviews: outsideLinkPreviews !== false,
        outsideLinkPreviewsWithGuests: outsideLinkPreviewsWithGuests !== false,
        linkPreviewBlockedDomains: cleanDomains(linkPreviewBlockedDomains),
        linkPreviewAllowedDomains: cleanDomains(linkPreviewAllowedDomains),
        linkPreviewCacheMinutes: typeof linkPreviewCacheMinutes === "number" && Number.isFinite(linkPreviewCacheMinutes) ? Math.max(0, Math.floor(linkPreviewCacheMinutes)) : 60,
      };
    },
    async linkPreviews(workspace: string, user?: string) {
      const cleanDomains = (entries: unknown): string[] => (Array.isArray(entries) ? entries : typeof entries === "string" ? entries.split(/[,\n\s]+/) : [])
        .map((entry) => String(entry).trim().toLowerCase())
        .filter(Boolean);
      const [workspaceCards, outside, withGuests, blockedDomains, allowedDomains, cacheMinutes, personal] = await Promise.all([
        value<boolean>(workspace, "chat.linkCards.workspace"),
        value<boolean>(workspace, "chat.linkPreviews.outside"),
        value<boolean>(workspace, "chat.linkPreviews.withGuests"),
        value<string[]>(workspace, "chat.linkPreviews.blockedDomains"),
        value<string[]>(workspace, "chat.linkPreviews.allowedDomains"),
        value<number>(workspace, "chat.linkPreviews.cacheMinutes"),
        user ? reader.value<boolean>("chat.linkPreviews.personal", { organization: workspace, user }).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      return {
        workspaceCards: workspaceCards !== false,
        outside: outside !== false,
        withGuests: withGuests !== false,
        blockedDomains: cleanDomains(blockedDomains),
        allowedDomains: cleanDomains(allowedDomains),
        cacheMinutes: typeof cacheMinutes === "number" && Number.isFinite(cacheMinutes) ? Math.max(0, Math.floor(cacheMinutes)) : 60,
        personal: personal !== false,
      };
    },
    historyOffExpiryHours: (workspace: string) => value<number>(workspace, "chat.historyOffExpiryHours"),
    perMinute: (workspace: string) => value<number>(workspace, "chat.messages.perMinute"),
    linkCardsWorkspace: (workspace: string) => value<boolean>(workspace, "chat.linkCards.workspace"),
    /**
     * What the organization lets a space's managers do with an agent (AGH-030 gives these the four levels with AX6).
     * How long an appointment may last is the organization's rule for grants, Identity's settings, read by their names
     * as the keeper of appointments reads them (AGH-003, AGP-032; the lead, 2026-12-04): Chat keeps no rule of its own.
     */
    async agents(workspace: string) {
      return {
        allowed: await value<boolean>(workspace, "chat.agents.allowed"), managedMode: await value<boolean>(workspace, "chat.agents.managedMode"),
        untilRevoked: (await reader.value<boolean>(GRANT_UNTIL_REVOKED_KEY, { organization: workspace }).catch(() => undefined)) ?? false,
        waitSeconds: await value<number>(workspace, "chat.agents.waitSeconds"), perHour: await value<number>(workspace, "chat.agents.perHour"),
        perDay: await value<number>(workspace, "chat.agents.perDay"), perThread: await value<number>(workspace, "chat.agents.perThread"),
        digestTime: await value<string>(workspace, "chat.agents.digestTime"), digestWeekday: await value<number>(workspace, "chat.agents.digestWeekday"),
        quietDays: await value<number>(workspace, "chat.agents.quietDays"), quietReplies: await value<number>(workspace, "chat.agents.quietReplies"),
        todoWeeklyTime: await value<string>(workspace, "chat.agents.todoWeeklyTime"), todoWeeklyWeekday: await value<number>(workspace, "chat.agents.todoWeeklyWeekday"),
        todoDueDayTime: await value<string>(workspace, "chat.agents.todoDueDayTime"),
        welcomeBatchSeconds: await value<number>(workspace, "chat.agents.welcomeBatchSeconds"), inactiveDays: await value<number>(workspace, "chat.agents.inactiveDays"),
      };
    },
    /** What the composer may capture, and the longest screen recording it makes (CHAT-169). */
    async capture(workspace: string, user: string) {
      // Read for the person, so that what their department or group is given holds for them.
      const of = async <T extends ConfigValue>(key: string) => (await reader.value<T>(key, { organization: workspace, user }).catch(() => undefined)) ?? defaults.get(key) as T;
      const [screenshots, screenRecording, seconds, videoMessage, videoSeconds] = await Promise.all([
        of<boolean>("chat.screenshots.enabled"), of<boolean>("chat.screenRecording.enabled"), of<number>("chat.screenRecording.maxSeconds"),
        of<boolean>("chat.videoMessages.enabled"), of<number>("chat.videoMessage.maxSeconds"),
      ]);
      return {
        screenshots: screenshots !== false,
        screenRecording: screenRecording !== false,
        screenRecordingSeconds: typeof seconds === "number" && Number.isFinite(seconds) ? Math.min(SCREEN_RECORDING_SECONDS_LIMIT, Math.max(10, Math.floor(seconds))) : SCREEN_RECORDING_SECONDS,
        videoMessage: videoMessage !== false,
        videoMessageSeconds: typeof videoSeconds === "number" && Number.isFinite(videoSeconds) ? Math.min(VIDEO_MESSAGE_SECONDS, Math.max(10, Math.floor(videoSeconds))) : VIDEO_MESSAGE_SECONDS,
      };
    },
    /**
     * Whether voice messages may be sent, and the longest one. The length is the models module's setting for
     * recordings, read by its name so that one number holds for both; without that module it is Google Chat's.
     */
    async voice(workspace: string) {
      const longest = await reader.value<number>(VOICE_MESSAGE_SECONDS_KEY, { organization: workspace }).catch(() => undefined);
      return { messages: await value<boolean>(workspace, "chat.voiceMessages"), maxSeconds: longest ?? VOICE_MESSAGE_SECONDS };
    },
  };
}
export type ChatSettings = ReturnType<typeof chatSettingsOf>;
