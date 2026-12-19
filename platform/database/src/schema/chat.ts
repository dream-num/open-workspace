import type { HistoryGrant, MeetingCard, MessageClip, Notice, OutsideLinkPreview, SpaceSettings } from "@open-workspace/chat-contracts";
import type {
  ChatRepository, StoredEmoji, ConversationDetails, StoredForwardRule, Follow, ReadPosition, ReceiptShare, StoredConversation, StoredEphemeralConfig, StoredMember, StoredMessage, StoredNotification, StoredReaction, StoredSpaceAgent, StoredVoice,
  UnpromptedMessage, ThreadResolution, StoredFaq, AnswerFeedback, DigestSubscriber, StoredDecision, StoredDigest,
  StoredTodoReminder, StoredTodoPreference, StoredTodoWeekly, StoredSpaceMeeting,
  StoredPin, PendingWelcome, StoredFlag, StoredInactiveProposal, MemberActivity,
  StoredPoll, StoredPollVote, StoredPollAnonVote, StoredSurvey, StoredSurveyAnswer, StoredSurveyResponse,
  StoredStandupConfig, StoredStandupRound, StoredStandupPrompt, StoredChatInvitation,
  ProviderEventType, StoredProviderEvent, StoredProviderMedia, StoredLinkPreviewCache, StoredStarredMessage,
  StoredChatSection, StoredChatSectionItem, MessageDetails,
} from "@open-workspace/chat-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Chat's tables (modules/chat, M1): conversations and their members as the workspace decides them, the index of the
 * messages the provider keeps (who wrote what where and when, threads, mentions, files; never the text), reactions,
 * each person's read positions, followed threads, notifications and pause, how far the provider's events were read,
 * and the folders uploads go to. Lists and small records are JSON text in both databases.
 *
 * The statements are written once, here, as steps that each ask one query and are handed its rows; SQLite runs them
 * at once (sqlite/chat.ts) and PostgreSQL in turn (postgres/chat.ts), so the two cannot drift apart. Placeholders are
 * `?`; PostgreSQL's runner numbers them.
 */

const tables = (big: string) => `
  CREATE TABLE chat_conversations (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    room_id TEXT,
    allows_guests INTEGER NOT NULL,
    discoverable INTEGER NOT NULL,
    settings TEXT NOT NULL,
    direct_key TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    changed_at ${big} NOT NULL,
    last_position ${big} NOT NULL,
    last_activity_at ${big} NOT NULL,
    deleted_at ${big},
    version INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE UNIQUE INDEX chat_conversations_direct ON chat_conversations (workspace_id, direct_key) WHERE direct_key IS NOT NULL;
  CREATE INDEX chat_conversations_room ON chat_conversations (workspace_id, room_id);
  CREATE TABLE chat_members (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    state TEXT NOT NULL,
    first_position ${big} NOT NULL,
    history TEXT NOT NULL,
    added_by TEXT,
    added_at ${big} NOT NULL,
    notify TEXT NOT NULL,
    muted INTEGER NOT NULL,
    starred INTEGER NOT NULL,
    changed_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, user_id),
    FOREIGN KEY (workspace_id, conversation_id) REFERENCES chat_conversations (workspace_id, id)
  );
  CREATE INDEX chat_members_user ON chat_members (workspace_id, user_id, state);
  CREATE TABLE chat_counters (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id),
    value ${big} NOT NULL
  );
  CREATE TABLE chat_messages (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    position ${big} NOT NULL,
    thread_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    sent_at ${big} NOT NULL,
    edited_at ${big},
    edit_event TEXT,
    removed_at ${big},
    removed_by TEXT,
    mentions TEXT NOT NULL,
    everyone INTEGER NOT NULL,
    files TEXT NOT NULL,
    meeting TEXT,
    notice TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE UNIQUE INDEX chat_messages_event ON chat_messages (workspace_id, event_id);
  CREATE INDEX chat_messages_timeline ON chat_messages (workspace_id, conversation_id, thread_id, position);
  CREATE INDEX chat_messages_sent ON chat_messages (workspace_id, sent_at);
  CREATE TABLE chat_mentions (
    workspace_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    position ${big} NOT NULL,
    PRIMARY KEY (workspace_id, message_id, user_id)
  );
  CREATE INDEX chat_mentions_user ON chat_mentions (workspace_id, user_id, position);
  CREATE TABLE chat_files (
    workspace_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    position ${big} NOT NULL,
    PRIMARY KEY (workspace_id, message_id, file_id)
  );
  CREATE INDEX chat_files_conversation ON chat_files (workspace_id, conversation_id, position);
  CREATE TABLE chat_reactions (
    workspace_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, event_id)
  );
  CREATE UNIQUE INDEX chat_reactions_one ON chat_reactions (workspace_id, message_id, user_id, emoji);
  CREATE TABLE chat_reads (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    position ${big} NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, user_id, thread_id)
  );
  CREATE TABLE chat_follows (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    following INTEGER NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, thread_id, user_id)
  );
  CREATE INDEX chat_follows_user ON chat_follows (workspace_id, user_id, following);
  CREATE TABLE chat_notifications (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    position ${big} NOT NULL,
    reason TEXT NOT NULL,
    at ${big} NOT NULL,
    read_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX chat_notifications_user ON chat_notifications (workspace_id, user_id, at);
  CREATE TABLE chat_pauses (
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    until ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE chat_streams (
    workspace_id TEXT PRIMARY KEY,
    since TEXT NOT NULL,
    at ${big} NOT NULL
  );
  CREATE TABLE chat_upload_folders (
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id, conversation_id)
  );
`;

const guardEdits = `
  ALTER TABLE chat_messages ADD COLUMN retaining INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_messages ADD COLUMN pending_edits TEXT NOT NULL DEFAULT '[]';
`;
const broadcastIndex = `CREATE INDEX chat_messages_broadcasts ON chat_messages (workspace_id, conversation_id, position)
  WHERE everyone = 1 AND removed_at IS NULL AND notice IS NULL;`;
// The content index reads every message of an organization in its order, a page at a time (KG1).
const orderIndex = "CREATE INDEX chat_messages_order ON chat_messages (workspace_id, position);";
// A voice message's recording (V3): how long it is, its waveform, where the provider keeps it and where its transcript
// stands, as JSON like the other small records of a message. The transcript's text stays with the provider.
const voice = "ALTER TABLE chat_messages ADD COLUMN voice TEXT;";
// A video message's description (VM1, CHAT-166): its kind, length and size, as JSON like the voice column; the
// recording itself is the message's one Drive file. Forward only; no existing row changes.
const clip = "ALTER TABLE chat_messages ADD COLUMN clip TEXT;";
const appMessages = `
  ALTER TABLE chat_messages ADD COLUMN app TEXT;
  ALTER TABLE chat_conversations ADD COLUMN encrypted INTEGER;
`;
const stateSequence = "ALTER TABLE chat_messages ADD COLUMN state_sequence BIGINT;";
const forwardReceipts = `
CREATE TABLE chat_forward_operations (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id, operation)
);
CREATE TABLE chat_forward_deliveries (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, operation TEXT NOT NULL, address TEXT NOT NULL,
  message_id TEXT, task_id TEXT, origin_json TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id, operation, address),
  FOREIGN KEY (workspace_id, user_id, operation) REFERENCES chat_forward_operations(workspace_id, user_id, operation)
);
CREATE UNIQUE INDEX chat_forward_message ON chat_forward_deliveries(workspace_id, message_id);
`;

const forwardingRules = `
CREATE TABLE chat_forward_rules (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, conversation_id TEXT NOT NULL, removed INTEGER NOT NULL,
  rule_json TEXT NOT NULL, PRIMARY KEY (workspace_id, id)
);
CREATE INDEX chat_forward_rules_source ON chat_forward_rules(workspace_id, conversation_id, removed, id);
`;

const forwardDepartment = "ALTER TABLE chat_conversations ADD COLUMN department_id TEXT REFERENCES workspace_groups(id) ON DELETE SET NULL;";

const privateChannelRule = `
  ALTER TABLE chat_forward_rules ADD COLUMN incoming_channel TEXT;
  CREATE UNIQUE INDEX chat_forward_rules_incoming ON chat_forward_rules(workspace_id, incoming_channel) WHERE incoming_channel IS NOT NULL;`;

// A space's agent (CA1; docs/design/agent-host.md, section 10): one row per space, which stays when an appointment
// ends, since the duties, the sources and the tone are the space's. The appointment in force is the delegation the
// identity module keeps; its id, its agent and its appointer are columns so that an end is found by any of them.
const spaceAgents = (big: string) => `
  CREATE TABLE chat_space_agents (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    delegation_id TEXT,
    agent_id TEXT,
    appointed_by TEXT,
    mode TEXT NOT NULL,
    record TEXT NOT NULL,
    revision INTEGER NOT NULL,
    changed_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id),
    FOREIGN KEY (workspace_id, conversation_id) REFERENCES chat_conversations (workspace_id, id)
  );
  CREATE UNIQUE INDEX chat_space_agents_delegation ON chat_space_agents (workspace_id, delegation_id) WHERE delegation_id IS NOT NULL;
  CREATE INDEX chat_space_agents_appointer ON chat_space_agents (workspace_id, appointed_by) WHERE delegation_id IS NOT NULL;
`;
// What the agent posted without being mentioned, with its time: the limits of managed mode count them (AGH-032).
const unpromptedMessages = (big: string) => `
  CREATE TABLE chat_agent_unprompted (
    workspace_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, message_id)
  );
  CREATE INDEX chat_agent_unprompted_space ON chat_agent_unprompted (workspace_id, conversation_id, at);
`;

// Public answers (CA2): a thread taken as done, a space's frequent questions, and what members said of an answer.
const publicAnswers = (big: string) => `
  CREATE TABLE chat_thread_resolutions (
    workspace_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    resolved_by TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, thread_id)
  );
  CREATE TABLE chat_agent_faq (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    state TEXT NOT NULL,
    record TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX chat_agent_faq_space ON chat_agent_faq (workspace_id, conversation_id, at);
  CREATE TABLE chat_agent_feedback (
    workspace_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    verdict TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, message_id, user_id)
  );
`;

// A space agent's summaries (CA5): who asked for the space's digest in private, each digest made once per reader and
// period (the posted one under the empty reader), what posting a file gave the conversation on it (a card sent as "can
// view" or "can edit"), and the decisions the agent added to the space's decision log, once per thread.
const summaries = (big: string) => `
  CREATE TABLE chat_digest_subscribers (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, user_id)
  );
  CREATE TABLE chat_agent_digests (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    reader_id TEXT NOT NULL,
    period TEXT NOT NULL,
    record TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE UNIQUE INDEX chat_agent_digests_once ON chat_agent_digests (workspace_id, conversation_id, reader_id, period);
  CREATE INDEX chat_agent_digests_reader ON chat_agent_digests (workspace_id, conversation_id, reader_id, at);
  ALTER TABLE chat_messages ADD COLUMN shared TEXT;
  CREATE TABLE chat_agent_decisions (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    record TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, thread_id)
  );
`;

/**
 * To-dos in a space (CA4; requirements-agent-host, AGH-232 to AGH-234): reminders sent per (todo, kind, due_key) so
 * each fires at most once and maps posted reminder messages back to their to-do for check-mark completion; per-member
 * private-reminder preferences; and weekly open-items records per space and period.
 */
const spaceTodos = (big: string) => `
  CREATE TABLE chat_agent_todo_reminders (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    todo_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    due_key TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    message_id TEXT,
    thread_id TEXT,
    sent_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, todo_id, kind, due_key)
  );
  CREATE INDEX chat_agent_todo_reminders_message ON chat_agent_todo_reminders (workspace_id, message_id);
  CREATE INDEX chat_agent_todo_reminders_thread ON chat_agent_todo_reminders (workspace_id, conversation_id, thread_id);
  CREATE TABLE chat_space_todo_prefs (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    remind_in_private INTEGER NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, user_id)
  );
  CREATE TABLE chat_agent_todo_weekly (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    period TEXT NOT NULL,
    message_id TEXT,
    sent_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, period)
  );
`;

// Arranging meetings from a space (CA6; AGH-250 to AGH-253): proposed slots, votes, confirmed event & Meet link,
// reminder & start-card delivery, and posted minutes card.
const spaceMeetings = (big: string) => `
  CREATE TABLE chat_agent_meetings (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    state TEXT NOT NULL,
    meet_id TEXT,
    poll_message_id TEXT,
    calendar_event_id TEXT,
    record TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX chat_agent_meetings_space ON chat_agent_meetings (workspace_id, conversation_id, created_at);
  CREATE INDEX chat_agent_meetings_meet ON chat_agent_meetings (workspace_id, meet_id);
  CREATE INDEX chat_agent_meetings_poll ON chat_agent_meetings (workspace_id, poll_message_id);
`;

// Managing the group in a space (CA3; AGH-220 to AGH-227): pinned messages for people and agents, pending welcome
// batches for joins within the batch window, private rule violation flags for space managers, and inactive-member
// removal proposals that managers decide in person.
const spaceManagement = (big: string) => `
  CREATE TABLE chat_pins (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    pinned_by TEXT NOT NULL,
    pinned_at ${big} NOT NULL,
    note TEXT,
    by_agent TEXT,
    PRIMARY KEY (workspace_id, conversation_id, message_id)
  );
  CREATE INDEX chat_pins_space ON chat_pins (workspace_id, conversation_id, pinned_at);
  CREATE TABLE chat_welcome_pending (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at ${big} NOT NULL,
    batch_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, user_id)
  );
  CREATE INDEX chat_welcome_pending_batch ON chat_welcome_pending (workspace_id, conversation_id, batch_id);
  CREATE TABLE chat_agent_flags (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    rule_text TEXT NOT NULL,
    reason TEXT NOT NULL,
    state TEXT NOT NULL,
    flagged_by TEXT NOT NULL,
    flagged_at ${big} NOT NULL,
    resolved_by TEXT,
    resolved_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE UNIQUE INDEX chat_agent_flags_once ON chat_agent_flags (workspace_id, conversation_id, message_id, rule_text);
  CREATE INDEX chat_agent_flags_space ON chat_agent_flags (workspace_id, conversation_id, state, flagged_at);
  CREATE TABLE chat_agent_inactive (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    last_active_at ${big} NOT NULL,
    inactive_days INTEGER NOT NULL,
    state TEXT NOT NULL,
    proposed_by TEXT NOT NULL,
    proposed_at ${big} NOT NULL,
    decided_by TEXT,
    decided_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE UNIQUE INDEX chat_agent_inactive_open ON chat_agent_inactive (workspace_id, conversation_id, user_id) WHERE state = 'proposed';
  CREATE INDEX chat_agent_inactive_space ON chat_agent_inactive (workspace_id, conversation_id, state, proposed_at);
`;

// Asynchronous work in a space (CA7; AGH-260 to AGH-262):
// - Polls: named votes live in chat_poll_votes; anonymous polls separate duplicate prevention (chat_poll_receipts,
//   no timestamp or option) from unlinked votes (chat_poll_anon_votes, no user_id or timestamp, random UUID).
// - Surveys: chat_survey_receipts tracks participation without any timestamp or response foreign key; anonymous
//   chat_survey_responses rows store respondent_id = NULL, submitted_at = NULL, and a random UUID id.
// - Daily stand-ups: per-space schedule config, working-day rounds, and per-participant prompts/answers.
const spaceAsyncWork = (big: string) => `
  CREATE TABLE chat_polls (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT,
    message_id TEXT NOT NULL,
    state TEXT NOT NULL,
    anonymous INTEGER NOT NULL,
    closes_at ${big},
    record TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX chat_polls_conversation ON chat_polls (workspace_id, conversation_id, created_at);
  CREATE INDEX chat_polls_message ON chat_polls (workspace_id, message_id);

  CREATE TABLE chat_poll_votes (
    workspace_id TEXT NOT NULL,
    poll_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    option_index INTEGER NOT NULL,
    voted_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, poll_id, user_id, option_index)
  );
  CREATE INDEX chat_poll_votes_poll ON chat_poll_votes (workspace_id, poll_id);

  CREATE TABLE chat_poll_receipts (
    workspace_id TEXT NOT NULL,
    poll_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, poll_id, user_id)
  );

  CREATE TABLE chat_poll_anon_votes (
    workspace_id TEXT NOT NULL,
    poll_id TEXT NOT NULL,
    id TEXT NOT NULL,
    option_index INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, poll_id, id)
  );

  CREATE TABLE chat_surveys (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT,
    message_id TEXT NOT NULL,
    state TEXT NOT NULL,
    anonymous INTEGER NOT NULL,
    closes_at ${big},
    record TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX chat_surveys_conversation ON chat_surveys (workspace_id, conversation_id, created_at);
  CREATE INDEX chat_surveys_message ON chat_surveys (workspace_id, message_id);

  CREATE TABLE chat_survey_receipts (
    workspace_id TEXT NOT NULL,
    survey_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, survey_id, user_id)
  );

  CREATE TABLE chat_survey_responses (
    workspace_id TEXT NOT NULL,
    survey_id TEXT NOT NULL,
    id TEXT NOT NULL,
    respondent_id TEXT,
    answers TEXT NOT NULL,
    submitted_at ${big},
    PRIMARY KEY (workspace_id, survey_id, id)
  );

  CREATE TABLE chat_standups (
    workspace_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    config TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id)
  );

  CREATE TABLE chat_standup_rounds (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    date TEXT NOT NULL,
    state TEXT NOT NULL,
    message_id TEXT,
    record TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, conversation_id, date)
  );
  CREATE INDEX chat_standup_rounds_space ON chat_standup_rounds (workspace_id, conversation_id, created_at);

  CREATE TABLE chat_standup_prompts (
    workspace_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    prompted_at ${big} NOT NULL,
    reminded_at ${big},
    submitted_at ${big},
    answers TEXT,
    PRIMARY KEY (workspace_id, round_id, user_id)
  );
  CREATE INDEX chat_standup_prompts_space ON chat_standup_prompts (workspace_id, conversation_id, user_id);
`;

// BP33: per-conversation history toggle (`history_enabled`) and pending Chat invitations queue (`chat_invitations`).
const chatPoliciesBp33 = (big: string) => `
  ALTER TABLE chat_conversations ADD COLUMN history_enabled INTEGER NOT NULL DEFAULT 1;

  CREATE TABLE chat_invitations (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    invited_by TEXT NOT NULL,
    role TEXT NOT NULL,
    history TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at ${big} NOT NULL,
    responded_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, conversation_id) REFERENCES chat_conversations (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX chat_invitations_user ON chat_invitations (workspace_id, user_id, state, created_at);
  CREATE UNIQUE INDEX chat_invitations_pending ON chat_invitations (workspace_id, conversation_id, user_id) WHERE state = 'pending';
`;

const chatMessageRecall = `
  ALTER TABLE chat_messages ADD COLUMN removed_kind TEXT;
  ALTER TABLE chat_messages ADD COLUMN removed_mode TEXT;
  CREATE INDEX IF NOT EXISTS chat_notifications_message ON chat_notifications (workspace_id, message_id);
`;

// Built-in stateless Chat provider store: events and voice-recording metadata kept in the workspace database
// (SQLite and PostgreSQL) so Chat works out of the box without Matrix/Tuwunel and scales horizontally across nodes.
const chatBuiltinProvider = (big: string) => `
  CREATE TABLE chat_provider_counters (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    value ${big} NOT NULL
  );
  CREATE TABLE chat_provider_events (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    seq ${big} NOT NULL,
    room_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    tx_key TEXT,
    event_type TEXT NOT NULL,
    sender TEXT,
    target_event_id TEXT,
    at ${big} NOT NULL,
    payload TEXT NOT NULL,
    search_text TEXT,
    redacted_at ${big},
    PRIMARY KEY (workspace_id, event_id)
  );
  CREATE UNIQUE INDEX chat_provider_events_seq ON chat_provider_events (workspace_id, seq);
  CREATE UNIQUE INDEX chat_provider_events_tx ON chat_provider_events (workspace_id, tx_key) WHERE tx_key IS NOT NULL;
  CREATE INDEX chat_provider_events_target ON chat_provider_events (workspace_id, room_id, target_event_id) WHERE target_event_id IS NOT NULL;
  CREATE INDEX chat_provider_events_room_seq ON chat_provider_events (workspace_id, room_id, seq) WHERE redacted_at IS NULL AND search_text IS NOT NULL;
  CREATE TABLE chat_provider_media (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    blob_key TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size ${big} NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
`;

const chatMessageLinks = `
  ALTER TABLE chat_messages ADD COLUMN links TEXT;
`;
// Outside https link preview cache and per-message stored preview metadata (LK4; CHAT-131 to CHAT-133).
const chatOutsideLinkPreviews = (big: string) => `
  CREATE TABLE chat_link_previews (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    url_hash TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    site_name TEXT,
    favicon_url TEXT,
    image_key TEXT,
    fetched_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, url_hash)
  );
  CREATE INDEX chat_link_previews_image ON chat_link_previews (workspace_id, image_key) WHERE image_key IS NOT NULL;
  ALTER TABLE chat_messages ADD COLUMN preview_json TEXT;
`;
// LK5 (CHAT-141, CHAT-142): private per-person starred messages and explicit unread mark tracking on chat_reads.
const chatStarredAndUnread = (big: string) => `
  CREATE TABLE chat_starred_messages (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    starred_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, person_id, message_id)
  );
  CREATE INDEX chat_starred_messages_person ON chat_starred_messages (workspace_id, person_id, starred_at DESC, message_id DESC);
  ALTER TABLE chat_reads ADD COLUMN marked_unread INTEGER NOT NULL DEFAULT 0;
`;
// CL1 (CHAT-150): unified lifecycle, personal pin & clear floor, classification flags for type-filtered search,
// and ephemeral conversation state. Strictly additive with NULL/0 defaults so existing rows receive no expiry.
const chatLifecycleAndEphemeral = `
  ALTER TABLE chat_members ADD COLUMN pinned_at BIGINT;
  ALTER TABLE chat_members ADD COLUMN cleared_before_position BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE chat_messages ADD COLUMN history_enabled INTEGER;
  ALTER TABLE chat_messages ADD COLUMN expires_at BIGINT;
  ALTER TABLE chat_messages ADD COLUMN unread_expires_at BIGINT;
  ALTER TABLE chat_messages ADD COLUMN read_triggered_at BIGINT;
  ALTER TABLE chat_messages ADD COLUMN has_image INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_messages ADD COLUMN has_video INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_messages ADD COLUMN has_link INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_messages ADD COLUMN has_file INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_messages ADD COLUMN classified_at BIGINT;
  ALTER TABLE chat_conversations ADD COLUMN ephemeral_config TEXT;
  ALTER TABLE chat_conversations ADD COLUMN ephemeral_ended_at BIGINT;
  ALTER TABLE chat_conversations ADD COLUMN ephemeral_ended_by TEXT;
  CREATE INDEX IF NOT EXISTS chat_messages_expires ON chat_messages (workspace_id, expires_at) WHERE expires_at IS NOT NULL AND removed_at IS NULL;
  CREATE INDEX IF NOT EXISTS chat_messages_unclassified ON chat_messages (workspace_id, position DESC) WHERE classified_at IS NULL AND removed_at IS NULL AND notice IS NULL;
  CREATE INDEX IF NOT EXISTS chat_messages_type_scan ON chat_messages (workspace_id, conversation_id, position DESC) WHERE removed_at IS NULL AND notice IS NULL;
`;
// Personal custom sidebar sections and conversation-to-section assignments (Google Chat / Slack style).
const chatCustomSections = (big: string) => `
  CREATE TABLE chat_sections (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    collapsed INTEGER NOT NULL DEFAULT 0,
    created_at ${big} NOT NULL,
    changed_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX chat_sections_user ON chat_sections (workspace_id, user_id, position, created_at);
  CREATE TABLE chat_section_items (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    section_id TEXT NOT NULL,
    assigned_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, conversation_id),
    FOREIGN KEY (workspace_id, section_id) REFERENCES chat_sections (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX chat_section_items_section ON chat_section_items (workspace_id, section_id);
`;

/*
 * MN1 (decision 0094; the owner, 2026-12-10): in Chat a message is delivered at once and only the mention's own alert
 * waits for the organization's delay. A row says that what marks the message as a mention for one person, the mention
 * count and the Mentions view, is held back; it leaves when the notifications module says the person was told, and
 * stays when the mention was undone or edited out.
 */
const mentionHolds = (big: string) => `
  CREATE TABLE chat_mention_holds (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    held_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, message_id, user_id)
  );
`;

const spaceGroups = `
  CREATE TABLE chat_space_groups (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id),
    FOREIGN KEY (workspace_id, conversation_id) REFERENCES chat_conversations (workspace_id, id) ON DELETE CASCADE
  );`;

const chatHuddle = "ALTER TABLE chat_conversations ADD COLUMN active_huddle TEXT;";
const chatConversationAvatar = `
  ALTER TABLE chat_conversations ADD COLUMN avatar_key TEXT;
`;

const customEmoji = `
  CREATE TABLE chat_emojis (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    creator TEXT NOT NULL,
    status TEXT NOT NULL,
    blob_key TEXT NOT NULL,
    PRIMARY KEY (workspace_id, name),
    UNIQUE (workspace_id, id)
  );
`;

// Existing private cursors have no receipt. Only an explicit, permitted read can populate this range.
const readReceipts = (big: string) => `
  CREATE TABLE chat_receipt_preferences (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, user_id TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  ALTER TABLE chat_reads ADD COLUMN receipt_policy TEXT;
  ALTER TABLE chat_reads ADD COLUMN receipt_revision INTEGER;
  ALTER TABLE chat_reads ADD COLUMN receipt_joined ${big};
  ALTER TABLE chat_reads ADD COLUMN receipt_from ${big};
  ALTER TABLE chat_reads ADD COLUMN receipt_through ${big};
  CREATE INDEX chat_shared_reads ON chat_reads (workspace_id, conversation_id, thread_id, receipt_policy, user_id)
    WHERE receipt_policy IS NOT NULL;
`;

// Unread counts probe one member's mentions separately for every visible conversation.
const conversationMentions = "CREATE INDEX chat_mentions_conversation ON chat_mentions (workspace_id, user_id, conversation_id, position);";

const directControls = `
  ALTER TABLE chat_members ADD COLUMN hidden_through BIGINT;
  ALTER TABLE chat_members ADD COLUMN blocked_peer TEXT;
  CREATE INDEX chat_blocked_peer ON chat_members (workspace_id, blocked_peer) WHERE blocked_peer IS NOT NULL;
`;

// Existing spaces keep an active internal manager. A former creator must not regain access.
const conversationOwners = `
  ALTER TABLE chat_conversations ADD COLUMN owner_id TEXT;
  UPDATE chat_conversations AS c SET owner_id = (
    SELECT m.user_id FROM chat_members m
    JOIN memberships a ON a.workspace_id = m.workspace_id AND a.user_id = m.user_id
    JOIN chat_conversations r ON r.workspace_id = m.workspace_id AND r.id = m.conversation_id
    WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.state = 'active'
      AND a.state = 'active' AND a.role <> 'guest' AND (r.kind = 'group' OR m.role = 'manager')
    ORDER BY CASE WHEN m.user_id = r.created_by THEN 0 ELSE 1 END, m.added_at, m.user_id LIMIT 1
  ) WHERE c.kind IN ('space', 'group') AND c.deleted_at IS NULL;
`;

export const chatMigrations: Migration[] = [
  { id: 873, name: "chat: separate room ownership from creation", sqlite: conversationOwners, postgres: conversationOwners },
  { id: 110, name: "chat: conversations, members, the index of messages, reads and notifications", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 111, name: "chat: track in-flight edits while retention runs", sqlite: guardEdits, postgres: guardEdits },
  { id: 112, name: "chat: index visible broadcasts for unread counts", sqlite: broadcastIndex, postgres: broadcastIndex },
  { id: 113, name: "chat: index messages in the organization's order", sqlite: orderIndex, postgres: orderIndex },
  { id: 114, name: "chat: keep a voice message's recording with its message", sqlite: voice, postgres: voice },
  { id: 235, name: "chat: index app posts and conversation encryption", sqlite: appMessages, postgres: appMessages },
  { id: 239, name: "chat: remember the latest task state sequence", sqlite: stateSequence, postgres: stateSequence },
  { id: 288, name: "chat: record retry-safe forwards and their original message", sqlite: forwardReceipts, postgres: forwardReceipts },
  { id: 294, name: "chat: track a conversation’s one-way forwarding rules and positions", sqlite: forwardingRules, postgres: forwardingRules },
  { id: 296, name: "chat: bind a conversation to a forwarding department", sqlite: forwardDepartment, postgres: forwardDepartment },
  { id: 298, name: "chat: pair one private platform channel with one standing rule", sqlite: privateChannelRule, postgres: privateChannelRule },
  { id: 336, name: "chat: a space's agent, its mode, duties and sources", sqlite: spaceAgents("INTEGER"), postgres: spaceAgents("BIGINT") },
  { id: 337, name: "chat: the unprompted messages of a space's agent, for its limits", sqlite: unpromptedMessages("INTEGER"), postgres: unpromptedMessages("BIGINT") },
  { id: 338, name: "chat: resolved threads, a space's frequent questions and feedback on answers", sqlite: publicAnswers("INTEGER"), postgres: publicAnswers("BIGINT") },
  { id: 339, name: "chat: a space agent's digests, who asks for them, and its decision log", sqlite: summaries("INTEGER"), postgres: summaries("BIGINT") },
  { id: 360, name: "chat: a space's to-do reminders, private-reminder preferences, and weekly open lists", sqlite: spaceTodos("INTEGER"), postgres: spaceTodos("BIGINT") },
  { id: 365, name: "chat: meetings arranged from a space thread", sqlite: spaceMeetings("INTEGER"), postgres: spaceMeetings("BIGINT") },
  { id: 385, name: "chat: pinned messages, batched welcomes, rule violation flags and inactive member proposals", sqlite: spaceManagement("INTEGER"), postgres: spaceManagement("BIGINT") },
  { id: 390, name: "chat: polls, anonymous surveys, and daily stand-ups in a space", sqlite: spaceAsyncWork("INTEGER"), postgres: spaceAsyncWork("BIGINT") },
  { id: 525, name: "chat: per-conversation history setting and pending invitations queue (BP33)", sqlite: chatPoliciesBp33("INTEGER"), postgres: chatPoliciesBp33("BIGINT") },
  { id: 703, name: "chat: record message recall kind and mode on removed messages (CHAT-112 to CHAT-116)", sqlite: chatMessageRecall, postgres: chatMessageRecall },
  { id: 704, name: "chat: built-in stateless provider events and voice media metadata", sqlite: chatBuiltinProvider("INTEGER"), postgres: chatBuiltinProvider("BIGINT") },
  { id: 775, name: "chat: store workspace resource links on messages (CHAT-130)", sqlite: chatMessageLinks, postgres: chatMessageLinks },
  { id: 776, name: "chat: outside link preview cache and message preview storage (LK4; CHAT-131 to CHAT-133)", sqlite: chatOutsideLinkPreviews("INTEGER"), postgres: chatOutsideLinkPreviews("BIGINT") },
  { id: 777, name: "chat: private starred messages and explicit unread marks (CHAT-141, CHAT-142)", sqlite: chatStarredAndUnread("INTEGER"), postgres: chatStarredAndUnread("BIGINT") },
  { id: 800, name: "chat_lifecycle_and_ephemeral", sqlite: chatLifecycleAndEphemeral, postgres: chatLifecycleAndEphemeral },
  { id: 828, name: "chat: personal custom sidebar sections and conversation assignments", sqlite: chatCustomSections("INTEGER"), postgres: chatCustomSections("BIGINT") },
  { id: 830, name: "chat: marks of a mention held back until its person is told (MN1)", sqlite: mentionHolds("INTEGER"), postgres: mentionHolds("BIGINT") },
  { id: 833, name: "chat: custom cover avatar key on group conversations and spaces", sqlite: chatConversationAvatar, postgres: chatConversationAvatar },
  { id: 834, name: "chat: a video message's description with its message (VM1)", sqlite: clip, postgres: clip },
  { id: 846, name: "chat: organization emoji submissions and approvals", sqlite: customEmoji, postgres: customEmoji },
  { id: 847, name: "chat: pause notifications for one conversation member", sqlite: "ALTER TABLE chat_members ADD COLUMN paused_until INTEGER;", postgres: "ALTER TABLE chat_members ADD COLUMN paused_until BIGINT;" },
  { id: 850, name: "chat: share read receipts separately from private read positions", sqlite: readReceipts("INTEGER"), postgres: readReceipts("BIGINT") },
  { id: 851, name: "chat: bound unread mention probes to one conversation", sqlite: conversationMentions, postgres: conversationMentions },
  { id: 857, name: "chat: active huddle on a conversation", sqlite: chatHuddle, postgres: chatHuddle },
  { id: 859, name: "chat: source-aware group membership in spaces", sqlite: spaceGroups, postgres: spaceGroups },
  { id: 860, name: "chat: private direct conversation visibility and blocks", sqlite: directControls, postgres: directControls },
];

/** The tables, in an order that keeps their references, for moving an installation between databases. */
export const chatTables = ["chat_emojis", "chat_mention_holds", "chat_forward_rules", "chat_forward_operations", "chat_forward_deliveries", "chat_conversations", "chat_space_groups", "chat_members", "chat_counters", "chat_messages", "chat_mentions", "chat_files", "chat_reactions", "chat_reads", "chat_receipt_preferences",
  "chat_follows", "chat_notifications", "chat_pauses", "chat_streams", "chat_upload_folders", "chat_space_agents", "chat_agent_unprompted", "chat_thread_resolutions", "chat_agent_faq", "chat_agent_feedback",
  "chat_digest_subscribers", "chat_agent_digests", "chat_agent_decisions", "chat_agent_todo_reminders", "chat_space_todo_prefs", "chat_agent_todo_weekly", "chat_agent_meetings", "chat_pins", "chat_welcome_pending", "chat_agent_flags", "chat_agent_inactive",
  "chat_polls", "chat_poll_votes", "chat_poll_receipts", "chat_poll_anon_votes", "chat_surveys", "chat_survey_receipts", "chat_survey_responses", "chat_standups", "chat_standup_rounds", "chat_standup_prompts", "chat_invitations",
  "chat_provider_counters", "chat_provider_events", "chat_provider_media", "chat_link_previews", "chat_starred_messages", "chat_sections", "chat_section_items"] as const;

// -----------------------------------------------------------------------------------------------------------------
// Rows and values.

type Row = Record<string, unknown>;
const text = (value: unknown) => value === null || value === undefined ? undefined : String(value);
const number = (value: unknown) => value === null || value === undefined ? undefined : Number(value);
const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);
const flag = (value: boolean) => value ? 1 : 0;

export const conversationRow = (row: Row): StoredConversation => ({
  workspace: String(row.workspace_id), id: String(row.id), kind: row.kind as StoredConversation["kind"], name: String(row.name),
  ...(row.department_id != null ? { department: String(row.department_id) } : {}),
  ...(row.active_huddle != null ? { huddle: String(row.active_huddle) } : {}),
  ...(row.description !== null ? { description: String(row.description) } : {}),
  ...(row.avatar_key !== undefined && row.avatar_key !== null ? { avatarKey: String(row.avatar_key) } : {}),
  ...(row.room_id !== null ? { room: String(row.room_id) } : {}),
  ...(row.encrypted !== null ? { encrypted: Boolean(Number(row.encrypted)) } : {}),
  ...(row.history_enabled !== undefined && row.history_enabled !== null ? { historyEnabled: Boolean(Number(row.history_enabled)) } : {}),
  ...(row.ephemeral_config !== undefined && row.ephemeral_config !== null ? { ephemeralConfig: JSON.parse(String(row.ephemeral_config)) as StoredEphemeralConfig } : {}),
  ...(row.ephemeral_ended_at !== undefined && row.ephemeral_ended_at !== null ? { ephemeralEndedAt: Number(row.ephemeral_ended_at) } : {}),
  ...(row.ephemeral_ended_by !== undefined && row.ephemeral_ended_by !== null ? { ephemeralEndedBy: String(row.ephemeral_ended_by) } : {}),
  allowsGuests: Boolean(Number(row.allows_guests)), discoverable: Boolean(Number(row.discoverable)), settings: JSON.parse(String(row.settings)) as SpaceSettings,
  ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}),
  ...(row.direct_key !== null ? { directKey: String(row.direct_key) } : {}), createdBy: String(row.created_by), createdAt: Number(row.created_at),
  changedAt: Number(row.changed_at), lastPosition: Number(row.last_position), lastActivityAt: Number(row.last_activity_at),
  ...(row.deleted_at !== null ? { deletedAt: Number(row.deleted_at) } : {}), version: Number(row.version),
});
const memberRow = (row: Row): StoredMember => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), user: String(row.user_id), role: row.role as StoredMember["role"],
  state: row.state as StoredMember["state"], firstPosition: Number(row.first_position), history: JSON.parse(String(row.history)) as HistoryGrant,
  ...(row.added_by !== null ? { addedBy: String(row.added_by) } : {}), addedAt: Number(row.added_at), notify: row.notify as StoredMember["notify"],
  ...(row.hidden_through != null ? { hiddenThrough: Number(row.hidden_through) } : {}),
  ...(row.blocked_peer != null ? { blockedPeer: String(row.blocked_peer) } : {}),
  ...(row.paused_until != null ? { conversationPausedUntil: Number(row.paused_until) } : {}),
  muted: Boolean(Number(row.muted)), starred: Boolean(Number(row.starred)),
  ...(row.pinned_at !== undefined && row.pinned_at !== null ? { pinnedAt: Number(row.pinned_at) } : {}),
  clearedBeforePosition: Number(row.cleared_before_position ?? 0),
  changedAt: Number(row.changed_at),
});
export const conversationMemberSelect = `SELECT c.*, m.conversation_id, m.user_id, m.role, m.state, m.first_position, m.history,
    m.added_by, m.added_at, m.notify, m.muted, m.paused_until, m.hidden_through, m.blocked_peer, m.starred, m.pinned_at, m.cleared_before_position, m.changed_at AS member_changed_at
  FROM chat_conversations c JOIN chat_members m ON m.workspace_id = c.workspace_id AND m.conversation_id = c.id`;
export const conversationMemberRow = (row: Row) => ({ conversation: conversationRow(row), member: memberRow({ ...row, changed_at: row.member_changed_at }) });
const parseStringArray = (raw: unknown): string[] => {
  const text = String(raw);
  return text === "[]" ? [] : JSON.parse(text) as string[];
};
export const messageRow = (row: Row): StoredMessage => {
  const message: StoredMessage = {
    workspace: String(row.workspace_id),
    conversation: String(row.conversation_id),
    id: String(row.id),
    eventId: String(row.event_id),
    position: Number(row.position),
    thread: String(row.thread_id),
    sender: String(row.sender),
    sentAt: Number(row.sent_at),
    mentions: parseStringArray(row.mentions),
    everyone: Boolean(Number(row.everyone)),
    files: parseStringArray(row.files),
  };
  if (row.edited_at != null) message.editedAt = Number(row.edited_at);
  if (row.edit_event != null) message.editEvent = String(row.edit_event);
  if (row.removed_at != null) message.removedAt = Number(row.removed_at);
  if (row.removed_by != null) message.removedBy = row.removed_by as StoredMessage["removedBy"];
  if (row.removed_kind != null) message.removedKind = row.removed_kind as StoredMessage["removedKind"];
  if (row.removed_mode != null) message.removedMode = row.removed_mode as StoredMessage["removedMode"];
  if (row.history_enabled != null) message.historyEnabled = Boolean(Number(row.history_enabled));
  if (row.expires_at != null) message.expiresAt = Number(row.expires_at);
  if (row.unread_expires_at != null) message.unreadExpiresAt = Number(row.unread_expires_at);
  if (row.read_triggered_at != null) message.readTriggeredAt = Number(row.read_triggered_at);
  if (Number(row.has_image)) message.hasImage = true;
  if (Number(row.has_video)) message.hasVideo = true;
  if (Number(row.has_link)) message.hasLink = true;
  if (Number(row.has_file)) message.hasFile = true;
  if (row.classified_at != null) message.classifiedAt = Number(row.classified_at);
  if (row.app != null) message.app = JSON.parse(String(row.app)) as StoredMessage["app"];
  if (row.state_sequence != null) message.stateSequence = Number(row.state_sequence);
  if (row.links != null) message.links = JSON.parse(String(row.links)) as StoredMessage["links"];
  if (row.shared != null) message.shared = JSON.parse(String(row.shared)) as StoredMessage["shared"];
  if (row.meeting != null) message.meeting = JSON.parse(String(row.meeting)) as MeetingCard;
  if (row.notice != null) message.notice = JSON.parse(String(row.notice)) as Notice;
  if (row.voice != null) message.voice = JSON.parse(String(row.voice)) as StoredVoice;
  if (row.clip != null) message.clip = JSON.parse(String(row.clip)) as MessageClip;
  if (row.preview_json != null) message.linkPreview = JSON.parse(String(row.preview_json)) as OutsideLinkPreview;
  return message;
};
const emojiRow = (row: Row): StoredEmoji => ({
  id: String(row.id), name: String(row.name), creator: String(row.creator), blob: String(row.blob_key), status: row.status as StoredEmoji["status"],
});
const reactionRow = (row: Row): StoredReaction => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), message: String(row.message_id), user: String(row.user_id),
  emoji: String(row.emoji), eventId: String(row.event_id), at: Number(row.at),
});
export const readRow = (row: Row): ReadPosition => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), user: String(row.user_id), thread: String(row.thread_id),
  position: Number(row.position), at: Number(row.at),
  ...(Number(row.marked_unread) ? { markedUnread: true } : {}),
});
const starredMessageRow = (row: Row): StoredStarredMessage => ({
  workspace: String(row.workspace_id), personId: String(row.person_id), messageId: String(row.message_id),
  conversationId: String(row.conversation_id), starredAt: Number(row.starred_at),
});
const followRow = (row: Row): Follow => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), thread: String(row.thread_id), user: String(row.user_id),
  following: Boolean(Number(row.following)), at: Number(row.at),
});
const notificationRow = (row: Row): StoredNotification => ({
  workspace: String(row.workspace_id), id: String(row.id), user: String(row.user_id), conversation: String(row.conversation_id), thread: String(row.thread_id),
  message: String(row.message_id), position: Number(row.position), reason: row.reason as StoredNotification["reason"], at: Number(row.at),
  ...(row.read_at !== null ? { readAt: Number(row.read_at) } : {}),
});

/** Everything of a space's agent but what the columns hold: the columns are what an end is found by. */
type SpaceAgentRecord = Omit<StoredSpaceAgent, "workspace" | "conversation" | "delegation" | "mode" | "revision" | "changedAt" | "appointedBy">;
const spaceAgentRow = (row: Row): StoredSpaceAgent => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id),
  ...(row.delegation_id !== null ? { delegation: String(row.delegation_id) } : {}),
  ...(JSON.parse(String(row.record)) as SpaceAgentRecord),
  ...(row.appointed_by !== null ? { appointedBy: String(row.appointed_by) } : {}),
  mode: row.mode as StoredSpaceAgent["mode"], revision: Number(row.revision), changedAt: Number(row.changed_at),
});
const unpromptedRow = (row: Row): UnpromptedMessage => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), message: String(row.message_id), thread: String(row.thread_id), at: Number(row.at),
});
const todoReminderRow = (row: Row): StoredTodoReminder => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), todo: String(row.todo_id),
  kind: row.kind as StoredTodoReminder["kind"], dueKey: String(row.due_key), owner: String(row.owner_id),
  ...(row.message_id !== null && row.message_id !== undefined ? { message: String(row.message_id) } : {}),
  ...(row.thread_id !== null && row.thread_id !== undefined ? { thread: String(row.thread_id) } : {}),
  sentAt: Number(row.sent_at),
});
const todoPreferenceRow = (row: Row): StoredTodoPreference => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), user: String(row.user_id),
  remindInPrivate: Boolean(Number(row.remind_in_private)), updatedAt: Number(row.updated_at),
});
const todoWeeklyRow = (row: Row): StoredTodoWeekly => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), period: String(row.period),
  ...(row.message_id !== null && row.message_id !== undefined ? { message: String(row.message_id) } : {}),
  sentAt: Number(row.sent_at),
});
const pinRow = (row: Row): StoredPin => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), message: String(row.message_id),
  pinnedBy: String(row.pinned_by), pinnedAt: Number(row.pinned_at),
  ...(row.note != null ? { note: String(row.note) } : {}), ...(row.by_agent != null ? { byAgent: String(row.by_agent) } : {}),
});
const welcomeRow = (row: Row): PendingWelcome => ({
  workspace: String(row.workspace_id), conversation: String(row.conversation_id), user: String(row.user_id),
  joinedAt: Number(row.joined_at), batchId: String(row.batch_id),
});
const flagRow = (row: Row): StoredFlag => ({
  workspace: String(row.workspace_id), id: String(row.id), conversation: String(row.conversation_id), message: String(row.message_id),
  rule: String(row.rule_text), reason: String(row.reason), state: row.state as StoredFlag["state"],
  flaggedBy: String(row.flagged_by), flaggedAt: Number(row.flagged_at),
  ...(row.resolved_by != null ? { resolvedBy: String(row.resolved_by) } : {}), ...(row.resolved_at != null ? { resolvedAt: Number(row.resolved_at) } : {}),
});
const inactiveRow = (row: Row): StoredInactiveProposal => ({
  workspace: String(row.workspace_id), id: String(row.id), conversation: String(row.conversation_id), user: String(row.user_id),
  lastActiveAt: Number(row.last_active_at), inactiveDays: Number(row.inactive_days), state: row.state as StoredInactiveProposal["state"],
  proposedBy: String(row.proposed_by), proposedAt: Number(row.proposed_at),
  ...(row.decided_by != null ? { decidedBy: String(row.decided_by) } : {}), ...(row.decided_at != null ? { decidedAt: Number(row.decided_at) } : {}),
});

const invitationRow = (row: Row): StoredChatInvitation => ({
  workspace: String(row.workspace_id), id: String(row.id), conversation: String(row.conversation_id), user: String(row.user_id),
  invitedBy: String(row.invited_by), role: row.role as StoredChatInvitation["role"],
  history: JSON.parse(String(row.history)) as HistoryGrant, state: row.state as StoredChatInvitation["state"],
  createdAt: Number(row.created_at), ...(row.responded_at !== null && row.responded_at !== undefined ? { respondedAt: Number(row.responded_at) } : {}),
});

export const providerEventRow = (row: Row): StoredProviderEvent => ({
  workspace: String(row.workspace_id),
  seq: Number(row.seq),
  room: String(row.room_id),
  eventId: String(row.event_id),
  ...(row.tx_key !== null && row.tx_key !== undefined ? { txKey: String(row.tx_key) } : {}),
  type: row.event_type as ProviderEventType,
  ...(row.sender !== null && row.sender !== undefined ? { sender: String(row.sender) } : {}),
  ...(row.target_event_id !== null && row.target_event_id !== undefined ? { target: String(row.target_event_id) } : {}),
  at: Number(row.at),
  payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
  ...(row.search_text !== null && row.search_text !== undefined ? { searchText: String(row.search_text) } : {}),
  ...(row.redacted_at !== null && row.redacted_at !== undefined ? { redactedAt: Number(row.redacted_at) } : {}),
});

const providerMediaRow = (row: Row): StoredProviderMedia => ({
  workspace: String(row.workspace_id),
  id: String(row.id),
  blobKey: String(row.blob_key),
  mediaType: String(row.media_type),
  size: Number(row.size),
  createdAt: Number(row.created_at),
});

const linkPreviewCacheRow = (row: Row): StoredLinkPreviewCache => ({
  workspace: String(row.workspace_id),
  urlHash: String(row.url_hash),
  url: String(row.url),
  title: String(row.title),
  ...(row.description !== null && row.description !== undefined ? { description: String(row.description) } : {}),
  ...(row.site_name !== null && row.site_name !== undefined ? { siteName: String(row.site_name) } : {}),
  ...(row.favicon_url !== null && row.favicon_url !== undefined ? { faviconUrl: String(row.favicon_url) } : {}),
  ...(row.image_key !== null && row.image_key !== undefined ? { imageKey: String(row.image_key) } : {}),
  fetchedAt: Number(row.fetched_at),
});

// -----------------------------------------------------------------------------------------------------------------
// The statements.

/** One query a step asks, and what it is handed back: the rows. */
export interface Query { sql: string; params: unknown[] }
export type Steps<T> = Generator<Query, T, Row[]>;
const q = (sql: string, ...params: unknown[]): Query => ({ sql, params: params.map((value) => value === undefined ? null : typeof value === "boolean" ? flag(value) : value) });
const list = (values: readonly unknown[]) => values.map(() => "?").join(", ");

/** Portable statements. PostgreSQL supplies its own scoped writer and page lookup. */
export type ChatStatements = { [K in Exclude<keyof ChatRepository, "atomically" | "scoped" | "orderedPost" | "orderedRead" | "orderedProviderMessage" | "pageFeatures" | "activitySnapshot" | "appendWithNotifications">]: ChatRepository[K] extends (...input: infer I) => Promise<infer O> ? (...input: I) => Steps<O> : never };

const notRemovedNorNotice = "m.removed_at IS NULL AND m.notice IS NULL";
/** Effective minimum readable position for member alias `cm` combining `first_position` and `cleared_before_position`. */
const memberFloor = "CASE WHEN cm.cleared_before_position > 0 AND cm.cleared_before_position + 1 > cm.first_position THEN cm.cleared_before_position + 1 ELSE cm.first_position END";
/** A person's read position on the thread (or main timeline) of `m`. */
const readOf = (user: string) => `COALESCE((SELECT r.position FROM chat_reads r WHERE r.workspace_id = m.workspace_id AND r.conversation_id = m.conversation_id AND r.user_id = ${user} AND r.thread_id = m.thread_id), 0)`;
/** What marks a message as a mention for a person is held back until the organization's delay has ended (MN1; chat_mention_holds). Names the person twice in `mentionsUser`. */
const markShown = (user: string) => `NOT EXISTS (SELECT 1 FROM chat_mention_holds h WHERE h.workspace_id = m.workspace_id AND h.message_id = m.id AND h.user_id = ${user})`;
const mentionsUser = (user: string) => `((m.everyone = 1 OR EXISTS (SELECT 1 FROM chat_mentions x WHERE x.workspace_id = m.workspace_id AND x.message_id = m.id AND x.user_id = ${user})) AND ${markShown(user)})`;

/** The activity snapshot and both portable readers use the same personal visibility rules. */
export const lastPreview = (time: string) => `SELECT recent.id FROM (
          SELECT m.id, m.notice, m.position FROM chat_messages m
          WHERE m.workspace_id = cm.workspace_id AND m.conversation_id = cm.conversation_id AND m.thread_id = ''
            AND m.position >= (${memberFloor}) AND (m.expires_at IS NULL OR m.expires_at > ${time})
          ORDER BY m.position DESC LIMIT 3
        ) recent WHERE recent.notice IS NULL ORDER BY recent.position DESC LIMIT 1`;

export const unreadTables = `FROM chat_members cm LEFT JOIN chat_reads main_read ON main_read.workspace_id = cm.workspace_id AND main_read.conversation_id = cm.conversation_id
        AND main_read.user_id = cm.user_id AND main_read.thread_id = ''`;

// A manually removed root can still have readable replies. A cleared or expired one cannot.
const visibleThreadRoot = (floor: string, time?: string) => `root.thread_id = '' AND root.position >= (${floor})
      AND (root.removed_by IS NULL OR root.removed_by <> 'expiry') AND root.notice IS NULL${time ? ` AND (root.expires_at IS NULL OR root.expires_at > ${time})` : ""}`;

// Start with the timeline's nonempty thread range. CROSS JOIN keeps SQLite on replies first
// and unary + keeps its position-only index from scanning a long reply-free timeline.
export function hasVisibleThreads(time: string) {
  return `EXISTS (SELECT 1 FROM chat_messages r CROSS JOIN chat_messages root
    WHERE root.workspace_id = r.workspace_id AND root.conversation_id = r.conversation_id AND root.id = r.thread_id
      AND r.workspace_id = cm.workspace_id AND r.conversation_id = cm.conversation_id AND r.thread_id > ''
      AND +r.position >= (${memberFloor}) AND ${visibleThreadRoot(memberFloor, time)}
      AND r.removed_at IS NULL AND r.notice IS NULL AND (r.expires_at IS NULL OR r.expires_at > ${time}))`;
}

export function unreadColumns(time?: string) {
  // A joined read marker gives the timeline index one starting position, even for a long, mostly read room.
  const after = (read: string) => `CASE WHEN (${memberFloor}) > COALESCE(${read}.position, 0) THEN (${memberFloor}) - 1 ELSE COALESCE(${read}.position, 0) END`;
  const notExpired = time ? ` AND (m.expires_at IS NULL OR m.expires_at > ${time})` : "";
  const eligible = `(m.app IS NOT NULL OR m.sender <> cm.user_id) AND ${notRemovedNorNotice}${notExpired}`;
  const eligibleMain = `(COALESCE(main_read.marked_unread, 0) = 1 OR m.app IS NOT NULL OR m.sender <> cm.user_id) AND ${notRemovedNorNotice}${notExpired}`;
  const eligibleThread = `(COALESCE(thread_read.marked_unread, 0) = 1 OR m.app IS NOT NULL OR m.sender <> cm.user_id) AND ${notRemovedNorNotice}${notExpired}`;
  return `(SELECT COUNT(*) FROM chat_messages m WHERE m.workspace_id = cm.workspace_id AND m.conversation_id = cm.conversation_id AND m.thread_id = ''
          AND m.position > ${after("main_read")} AND ${eligibleMain}) AS unread,
        (SELECT COUNT(*) FROM chat_mentions x JOIN chat_messages m ON m.workspace_id = x.workspace_id AND m.id = x.message_id
          WHERE x.workspace_id = cm.workspace_id AND x.user_id = cm.user_id AND x.conversation_id = cm.conversation_id AND x.position >= (${memberFloor})
            AND m.everyone = 0 AND ${markShown("cm.user_id")} AND ${eligible} AND m.position > ${readOf("cm.user_id")})
        + (SELECT COUNT(*) FROM chat_messages m WHERE m.workspace_id = cm.workspace_id AND m.conversation_id = cm.conversation_id
          AND m.everyone = 1 AND ${markShown("cm.user_id")} AND m.position >= (${memberFloor}) AND ${eligible} AND m.position > ${readOf("cm.user_id")}) AS mentions,
        (SELECT COUNT(*) FROM chat_follows f LEFT JOIN chat_reads thread_read ON thread_read.workspace_id = f.workspace_id
            AND thread_read.conversation_id = f.conversation_id AND thread_read.thread_id = f.thread_id AND thread_read.user_id = f.user_id
          WHERE f.workspace_id = cm.workspace_id AND f.conversation_id = cm.conversation_id AND f.user_id = cm.user_id AND f.following = 1
            AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.workspace_id = f.workspace_id AND m.conversation_id = f.conversation_id
              AND m.thread_id = f.thread_id AND m.position > ${after("thread_read")} AND ${eligibleThread})
            AND EXISTS (SELECT 1 FROM chat_messages root WHERE root.workspace_id = f.workspace_id AND root.conversation_id = f.conversation_id
              AND root.id = f.thread_id AND ${visibleThreadRoot(memberFloor, time)})) AS thread_unread`;
}
const threadStats = (root: string, total: Row, senders: Row[], last: Row[]) => {
  const repliers = senders.filter((row) => row.thread_id === root).sort((left, right) => Number(right.latest) - Number(left.latest)).slice(0, 3).map((row) => String(row.sender));
  return { root, replies: Number(total.replies), lastAt: Number(last.find((row) => row.thread_id === root)?.sent_at ?? 0), lastPosition: Number(total.last_position), repliers };
};

export function* messageDetails(workspace: string, user: string, ids: string[], engine: "sqlite" | "postgres" = "sqlite"): Steps<MessageDetails> {
  const details: MessageDetails = { reactions: [], starredIds: [], proposals: [], polls: [], surveys: [], forwards: [] };
  if (!ids.length) return details;
  // Each table is indexed by workspace and message (and reader for stars). A sparse
  // union uses one round trip without multiplying votes, forwards or reactions.
  // PostgreSQL can match a single array against each index directly. SQLite shares
  // a values list across branches to keep the number of bound parameters small.
  const pg = engine === "postgres";
  const page = pg ? "" : `page(id) AS (VALUES ${ids.map(() => "(CAST(? AS TEXT))").join(", ")}),`;
  const scope = pg ? "$1" : "?";
  const person = pg ? "$2" : "?";
  const match = pg ? "= ANY($3::text[])" : "IN (SELECT id FROM page)";
  const params = pg ? [workspace, user, ids] : [...ids, workspace, workspace, workspace, workspace, workspace, user, workspace];
  const rows = yield q(`WITH ${page}
    cards(kind, message_id, payload) AS (
      SELECT 'meeting', poll_message_id, record FROM chat_agent_meetings WHERE workspace_id = ${scope} AND poll_message_id ${match}
      UNION ALL SELECT 'poll', message_id, record FROM chat_polls WHERE workspace_id = ${scope} AND message_id ${match}
      UNION ALL SELECT 'survey', message_id, record FROM chat_surveys WHERE workspace_id = ${scope} AND message_id ${match}
      UNION ALL SELECT 'forward', message_id, origin_json FROM chat_forward_deliveries WHERE workspace_id = ${scope} AND message_id ${match}
      UNION ALL SELECT 'star', message_id, NULL FROM chat_starred_messages WHERE workspace_id = ${scope} AND person_id = ${person} AND message_id ${match}
    )
    SELECT 'reaction' AS kind, message_id, NULL AS payload, workspace_id, conversation_id, user_id, emoji, event_id, at
      FROM chat_reactions WHERE workspace_id = ${scope} AND message_id ${match}
    UNION ALL SELECT kind, message_id, payload, NULL, NULL, NULL, NULL, NULL, NULL FROM cards
    ORDER BY at, event_id`, ...params);
  for (const row of rows) {
    switch (row.kind) {
      case "reaction": details.reactions.push(reactionRow(row)); break;
      case "star": details.starredIds.push(String(row.message_id)); break;
      case "meeting": details.proposals.push(JSON.parse(String(row.payload))); break;
      case "poll": details.polls.push(JSON.parse(String(row.payload))); break;
      case "survey": details.surveys.push(JSON.parse(String(row.payload))); break;
      case "forward": details.forwards.push({ message: String(row.message_id), origin: JSON.parse(String(row.payload)) }); break;
    }
  }
  return details;
}

// PostgreSQL binds the position to a transactional counter result in the same statement.
export const allocatedPosition = Symbol("allocatedPosition");
type Positioned<T> = Omit<T, "position"> & { position: number | typeof allocatedPosition };

export function advancePosition(workspace: string) {
  return q(`INSERT INTO chat_counters (workspace_id, value) VALUES (?, 1)
    ON CONFLICT (workspace_id) DO UPDATE SET value = chat_counters.value + 1 RETURNING value`, workspace);
}

export function writeMessages(entries: Positioned<StoredMessage>[]) {
  const row = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
  return q(`INSERT INTO chat_messages (workspace_id, id, conversation_id, event_id, position, thread_id, sender, sent_at, edited_at, edit_event, removed_at, removed_by,
        removed_kind, removed_mode, history_enabled, expires_at, unread_expires_at, read_triggered_at, has_image, has_video, has_link, has_file, classified_at,
        mentions, everyone, files, links, shared, meeting, notice, voice, clip, app, state_sequence, preview_json)
        VALUES ${entries.map(() => row).join(", ")}
      ON CONFLICT (workspace_id, id) DO UPDATE SET conversation_id = excluded.conversation_id, event_id = excluded.event_id, position = excluded.position,
        thread_id = excluded.thread_id, sender = excluded.sender, sent_at = excluded.sent_at, edited_at = excluded.edited_at, edit_event = excluded.edit_event,
        removed_at = excluded.removed_at, removed_by = excluded.removed_by, removed_kind = excluded.removed_kind, removed_mode = excluded.removed_mode,
        history_enabled = excluded.history_enabled, expires_at = excluded.expires_at, unread_expires_at = excluded.unread_expires_at, read_triggered_at = excluded.read_triggered_at,
        has_image = excluded.has_image, has_video = excluded.has_video, has_link = excluded.has_link, has_file = excluded.has_file, classified_at = excluded.classified_at,
        mentions = excluded.mentions, everyone = excluded.everyone, files = excluded.files, links = excluded.links, shared = excluded.shared,
        meeting = excluded.meeting, notice = excluded.notice, voice = excluded.voice, clip = excluded.clip, app = excluded.app, state_sequence = excluded.state_sequence, preview_json = excluded.preview_json`,
    ...entries.flatMap(entry => [
      entry.workspace, entry.id, entry.conversation, entry.eventId, entry.position, entry.thread, entry.sender, entry.sentAt, entry.editedAt, entry.editEvent,
      entry.removedAt, entry.removedBy, entry.removedKind, entry.removedMode,
      entry.historyEnabled, entry.expiresAt, entry.unreadExpiresAt, entry.readTriggeredAt,
      Boolean(entry.hasImage), Boolean(entry.hasVideo), Boolean(entry.hasLink), Boolean(entry.hasFile), entry.classifiedAt,
      JSON.stringify(entry.mentions), entry.everyone, JSON.stringify(entry.files), json(entry.links), json(entry.shared), json(entry.meeting), json(entry.notice), json(entry.voice), json(entry.clip), json(entry.app), entry.stateSequence, json(entry.linkPreview),
    ]));
}

export function writeRead(entry: Positioned<ReadPosition>, share?: ReceiptShare) {
  if (share) {
    // Starting a new consent period must not publish messages read under the previous one.
    const same = `chat_reads.receipt_policy = excluded.receipt_policy AND chat_reads.receipt_revision = excluded.receipt_revision
      AND chat_reads.receipt_joined = excluded.receipt_joined`;
    return q(`INSERT INTO chat_reads (workspace_id, conversation_id, user_id, thread_id, position, at, marked_unread,
      receipt_policy, receipt_revision, receipt_joined, receipt_from, receipt_through) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, user_id, thread_id) DO UPDATE SET
        position = excluded.position, at = excluded.at, marked_unread = 0,
        receipt_policy = excluded.receipt_policy, receipt_revision = excluded.receipt_revision, receipt_joined = excluded.receipt_joined,
        receipt_from = CASE WHEN ${same} THEN chat_reads.receipt_from
          WHEN chat_reads.position >= excluded.receipt_from THEN chat_reads.position + 1 ELSE excluded.receipt_from END,
        receipt_through = CASE WHEN ${same} AND chat_reads.receipt_through > excluded.position THEN chat_reads.receipt_through ELSE excluded.position END
      WHERE chat_reads.position < excluded.position OR (chat_reads.marked_unread = 1 AND chat_reads.position <= excluded.position) RETURNING position`,
      entry.workspace, entry.conversation, entry.user, entry.thread, entry.position, entry.at,
      share.policy, share.revision, share.joined, share.floor, entry.position);
  }
  return writePlainReads([entry]);
}

export function writePlainReads(entries: Positioned<ReadPosition>[]) {
  return q(`INSERT INTO chat_reads (workspace_id, conversation_id, user_id, thread_id, position, at, marked_unread) VALUES ${entries.map(() => "(?, ?, ?, ?, ?, ?, 0)").join(", ")}
      ON CONFLICT (workspace_id, conversation_id, user_id, thread_id) DO UPDATE SET position = excluded.position, at = excluded.at, marked_unread = 0
      WHERE chat_reads.position < excluded.position OR (chat_reads.marked_unread = 1 AND chat_reads.position <= excluded.position) RETURNING position`,
    ...entries.flatMap(entry => [entry.workspace, entry.conversation, entry.user, entry.thread, entry.position, entry.at]));
}

export function clearNotifications(workspace: string, user: string, conversation: string, thread: string, upTo: number | typeof allocatedPosition, at: number) {
  return q(`UPDATE chat_notifications SET read_at = ? WHERE workspace_id = ? AND user_id = ? AND conversation_id = ? AND thread_id = ? AND position <= ? AND read_at IS NULL`,
    at, workspace, user, conversation, thread, upTo);
}

/** Independent writes under the Chat writer lock, after the message and provider ids have been checked. */
export function plainMessageWrites(entry: Positioned<StoredMessage>, at: number, latest = entry.sentAt) {
  const { workspace, conversation, position, sender: user, thread } = entry;
  return {
    message: writeMessages([entry]), activity: advanceConversation(workspace, conversation, position, at, latest),
    read: writeRead({ workspace, conversation, position, user, thread, at }),
    notifications: clearNotifications(workspace, user, conversation, thread, position, at),
  };
}

export function advanceConversation(workspace: string, conversation: string, position: number | typeof allocatedPosition, at: number, latest: number) {
  return q(`UPDATE chat_conversations SET last_position = ?, changed_at = ?,
    last_activity_at = CASE WHEN last_activity_at < ? THEN ? ELSE last_activity_at END
    WHERE workspace_id = ? AND id = ?`, position, at, latest, latest, workspace, conversation);
}

export function insertNotifications(workspace: string, batch: Positioned<StoredNotification>[], readAt?: ReadonlyMap<string, number>) {
  if (batch.some(entry => entry.workspace !== workspace)) throw new Error("Notification workspace mismatch.");
  const columns = "workspace_id, id, user_id, conversation_id, thread_id, message_id, position, reason, at" + (readAt ? ", read_at" : "");
  const row = "(?, ?, ?, ?, ?, ?, CAST(? AS BIGINT), ?, CAST(? AS BIGINT)" + (readAt ? ", CAST(? AS BIGINT))" : ")");
  return q(`WITH candidates (${columns}) AS (
      VALUES ${batch.map(() => row).join(", ")}
    ) INSERT INTO chat_notifications (${columns})
    SELECT c.* FROM candidates c WHERE NOT EXISTS (SELECT 1 FROM chat_pauses p
      WHERE p.workspace_id = c.workspace_id AND p.user_id = c.user_id AND p.until > c.at) RETURNING id`,
    ...batch.flatMap(entry => [workspace, entry.id, entry.user, entry.conversation, entry.thread, entry.message, entry.position, entry.reason, entry.at,
      ...(readAt ? [readAt.get(entry.id) ?? null] : [])]));
}

export const chatStatements: ChatStatements = {
  *spaceGroups(workspace, conversation) {
    const rows = yield conversation === undefined
      ? q("SELECT record FROM chat_space_groups WHERE workspace_id = ?", workspace)
      : q("SELECT record FROM chat_space_groups WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation);
    return rows.map(row => JSON.parse(String(row.record)));
  },
  *putSpaceGroups(entry) {
    if (!entry.links.length && !entry.removing.length) {
      yield q("DELETE FROM chat_space_groups WHERE workspace_id = ? AND conversation_id = ?", entry.workspace, entry.conversation);
      return;
    }
    yield q(`INSERT INTO chat_space_groups (workspace_id, conversation_id, record) VALUES (?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET record = excluded.record`,
    entry.workspace, entry.conversation, JSON.stringify(entry));
  },
  *pins(workspace, conversation) {
    return (yield q("SELECT * FROM chat_pins WHERE workspace_id = ? AND conversation_id = ? ORDER BY pinned_at DESC, message_id ASC", workspace, conversation)).map(pinRow);
  },
  *pin(workspace, conversation, message) {
    const [row] = yield q("SELECT * FROM chat_pins WHERE workspace_id = ? AND conversation_id = ? AND message_id = ?", workspace, conversation, message);
    return row && pinRow(row);
  },
  *putPin(entry) {
    yield q(`INSERT INTO chat_pins (workspace_id, conversation_id, message_id, pinned_by, pinned_at, note, by_agent) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, message_id) DO UPDATE SET pinned_by = excluded.pinned_by, pinned_at = excluded.pinned_at, note = excluded.note, by_agent = excluded.by_agent`,
    entry.workspace, entry.conversation, entry.message, entry.pinnedBy, entry.pinnedAt, entry.note, entry.byAgent);
  },
  *removePin(workspace, conversation, message) {
    const removed = yield q("DELETE FROM chat_pins WHERE workspace_id = ? AND conversation_id = ? AND message_id = ? RETURNING message_id", workspace, conversation, message);
    return removed.length > 0;
  },
  *pendingWelcomes(workspace, conversation, batchId) {
    return (batchId === undefined
      ? yield q("SELECT * FROM chat_welcome_pending WHERE workspace_id = ? AND conversation_id = ? ORDER BY joined_at ASC, user_id ASC", workspace, conversation)
      : yield q("SELECT * FROM chat_welcome_pending WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ? ORDER BY joined_at ASC, user_id ASC", workspace, conversation, batchId)
    ).map(welcomeRow);
  },
  *putPendingWelcome(entry) {
    yield q(`INSERT INTO chat_welcome_pending (workspace_id, conversation_id, user_id, joined_at, batch_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, user_id) DO UPDATE SET joined_at = excluded.joined_at, batch_id = excluded.batch_id`,
    entry.workspace, entry.conversation, entry.user, entry.joinedAt, entry.batchId);
  },
  *clearPendingWelcomes(workspace, conversation, batchId) {
    const rows = yield q("SELECT * FROM chat_welcome_pending WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ? ORDER BY joined_at ASC, user_id ASC", workspace, conversation, batchId);
    yield q("DELETE FROM chat_welcome_pending WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?", workspace, conversation, batchId);
    return rows.map(welcomeRow);
  },
  *flags(workspace, conversation) {
    return (yield q("SELECT * FROM chat_agent_flags WHERE workspace_id = ? AND conversation_id = ? ORDER BY flagged_at DESC, id ASC", workspace, conversation)).map(flagRow);
  },
  *flag(workspace, id) {
    const [row] = yield q("SELECT * FROM chat_agent_flags WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && flagRow(row);
  },
  *putFlag(entry) {
    const made = yield q(`INSERT INTO chat_agent_flags (workspace_id, id, conversation_id, message_id, rule_text, reason, state, flagged_by, flagged_at, resolved_by, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, conversation_id, message_id, rule_text) DO NOTHING RETURNING id`,
    entry.workspace, entry.id, entry.conversation, entry.message, entry.rule, entry.reason, entry.state, entry.flaggedBy, entry.flaggedAt, entry.resolvedBy, entry.resolvedAt);
    return made.length > 0;
  },
  *updateFlag(entry) {
    yield q(`UPDATE chat_agent_flags SET state = ?, resolved_by = ?, resolved_at = ? WHERE workspace_id = ? AND id = ?`,
      entry.state, entry.resolvedBy, entry.resolvedAt, entry.workspace, entry.id);
  },
  *inactiveProposals(workspace, conversation) {
    return (yield q("SELECT * FROM chat_agent_inactive WHERE workspace_id = ? AND conversation_id = ? ORDER BY proposed_at DESC, id ASC", workspace, conversation)).map(inactiveRow);
  },
  *inactiveProposal(workspace, id) {
    const [row] = yield q("SELECT * FROM chat_agent_inactive WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && inactiveRow(row);
  },
  *putInactiveProposal(entry) {
    const made = yield q(`INSERT INTO chat_agent_inactive (workspace_id, id, conversation_id, user_id, last_active_at, inactive_days, state, proposed_by, proposed_at, decided_by, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, conversation_id, user_id) WHERE state = 'proposed' DO NOTHING RETURNING id`,
    entry.workspace, entry.id, entry.conversation, entry.user, entry.lastActiveAt, entry.inactiveDays, entry.state, entry.proposedBy, entry.proposedAt, entry.decidedBy, entry.decidedAt);
    return made.length > 0;
  },
  *updateInactiveProposal(entry) {
    yield q(`UPDATE chat_agent_inactive SET state = ?, decided_by = ?, decided_at = ? WHERE workspace_id = ? AND id = ?`,
      entry.state, entry.decidedBy, entry.decidedAt, entry.workspace, entry.id);
  },
  *memberActivity(workspace, conversation) {
    const posted = yield q(`SELECT sender AS user_id, MAX(sent_at) AS last_at FROM chat_messages
      WHERE workspace_id = ? AND conversation_id = ? AND removed_at IS NULL AND app IS NULL AND notice IS NULL GROUP BY sender`, workspace, conversation);
    const reads = yield q(`SELECT user_id, MAX(at) AS last_at FROM chat_reads
      WHERE workspace_id = ? AND conversation_id = ? GROUP BY user_id`, workspace, conversation);
    const map = new Map<string, MemberActivity>();
    const touch = (user: string) => map.get(user) ?? map.set(user, { user, lastMessageAt: 0, lastReadAt: 0 }).get(user)!;
    for (const row of posted) touch(String(row.user_id)).lastMessageAt = Number(row.last_at);
    for (const row of reads) touch(String(row.user_id)).lastReadAt = Number(row.last_at);
    return [...map.values()].sort((left, right) => left.user < right.user ? -1 : 1);
  },
  *forgetManagementRecords(workspace, conversation, messages) {
    if (messages !== undefined) {
      if (!messages.length) return;
      const ids = [...messages];
      yield q(`DELETE FROM chat_pins WHERE workspace_id = ? AND conversation_id = ? AND message_id IN (${list(ids)})`, workspace, conversation, ...ids);
      yield q(`DELETE FROM chat_agent_flags WHERE workspace_id = ? AND conversation_id = ? AND message_id IN (${list(ids)})`, workspace, conversation, ...ids);
      return;
    }
    yield q("DELETE FROM chat_pins WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation);
    yield q("DELETE FROM chat_agent_flags WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation);
    yield q("DELETE FROM chat_welcome_pending WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation);
    yield q("DELETE FROM chat_agent_inactive WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation);
  },
  *resolutions(workspace, threads) {
    if (!threads.length) return [];
    const rows = yield q(`SELECT * FROM chat_thread_resolutions WHERE workspace_id = ? AND thread_id IN (${list(threads)})`, workspace, ...threads);
    return rows.map(row => ({ workspace, conversation: String(row.conversation_id), thread: String(row.thread_id), by: String(row.resolved_by), at: Number(row.at) }));
  },
  *resolution(workspace, thread) {
    const [row] = yield q("SELECT * FROM chat_thread_resolutions WHERE workspace_id = ? AND thread_id = ?", workspace, thread);
    return row && { workspace: String(row.workspace_id), conversation: String(row.conversation_id), thread: String(row.thread_id), by: String(row.resolved_by), at: Number(row.at) } satisfies ThreadResolution;
  },
  *putResolution(entry) {
    yield q(`INSERT INTO chat_thread_resolutions (workspace_id, thread_id, conversation_id, resolved_by, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, thread_id) DO UPDATE SET resolved_by = excluded.resolved_by, at = excluded.at`, entry.workspace, entry.thread, entry.conversation, entry.by, entry.at);
  },
  *faqs(workspace, conversation) {
    return (yield q("SELECT record FROM chat_agent_faq WHERE workspace_id = ? AND conversation_id = ? ORDER BY at, id", workspace, conversation)).map((row) => JSON.parse(String(row.record)) as StoredFaq);
  },
  *faq(workspace, id) {
    const [row] = yield q("SELECT record FROM chat_agent_faq WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && JSON.parse(String(row.record)) as StoredFaq;
  },
  *putFaq(entry) {
    yield q(`INSERT INTO chat_agent_faq (workspace_id, id, conversation_id, thread_id, state, record, at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, record = excluded.record`, entry.workspace, entry.id, entry.conversation, entry.thread, entry.state, JSON.stringify(entry), entry.at);
  },
  *removeFaq(workspace, id) {
    yield q("DELETE FROM chat_agent_faq WHERE workspace_id = ? AND id = ?", workspace, id);
  },
  *feedback(workspace, messages) {
    if (!messages.length) return [];
    return (yield q(`SELECT * FROM chat_agent_feedback WHERE workspace_id = ? AND message_id IN (${list(messages)}) ORDER BY at, user_id`, workspace, ...messages)).map((row) => ({
      workspace: String(row.workspace_id), conversation: String(row.conversation_id), message: String(row.message_id), user: String(row.user_id),
      verdict: row.verdict as AnswerFeedback["verdict"], at: Number(row.at),
    }));
  },
  *putFeedback(entry) {
    yield q(`INSERT INTO chat_agent_feedback (workspace_id, message_id, user_id, conversation_id, verdict, at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, message_id, user_id) DO UPDATE SET verdict = excluded.verdict, at = excluded.at`, entry.workspace, entry.message, entry.user, entry.conversation, entry.verdict, entry.at);
  },
  *digestSubscribers(workspace, conversation) {
    return (yield q("SELECT * FROM chat_digest_subscribers WHERE workspace_id = ? AND conversation_id = ? ORDER BY at, user_id", workspace, conversation)).map((row): DigestSubscriber => ({
      workspace: String(row.workspace_id), conversation: String(row.conversation_id), user: String(row.user_id), at: Number(row.at),
    }));
  },
  *putDigestSubscriber(entry) {
    yield q("INSERT INTO chat_digest_subscribers (workspace_id, conversation_id, user_id, at) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, conversation_id, user_id) DO NOTHING",
      entry.workspace, entry.conversation, entry.user, entry.at);
  },
  *removeDigestSubscriber(workspace, conversation, user) {
    yield q("DELETE FROM chat_digest_subscribers WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?", workspace, conversation, user);
  },
  *putDigest(entry) {
    const { workspace, conversation, id, reader, period, at, ...record } = entry;
    const made = yield q(`INSERT INTO chat_agent_digests (workspace_id, id, conversation_id, reader_id, period, record, at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, reader_id, period) DO NOTHING RETURNING id`, workspace, id, conversation, reader, period, JSON.stringify(record), at);
    return made.length > 0;
  },
  *putDecision(entry) {
    const { workspace, conversation, thread, at, ...record } = entry;
    const made = yield q(`INSERT INTO chat_agent_decisions (workspace_id, conversation_id, thread_id, record, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, thread_id) DO NOTHING RETURNING thread_id`, workspace, conversation, thread, JSON.stringify(record), at);
    return made.length > 0;
  },
  *decisions(workspace, conversation) {
    return (yield q("SELECT * FROM chat_agent_decisions WHERE workspace_id = ? AND conversation_id = ? ORDER BY at, thread_id", workspace, conversation)).map((row): StoredDecision => ({
      workspace: String(row.workspace_id), conversation: String(row.conversation_id), thread: String(row.thread_id),
      ...(JSON.parse(String(row.record)) as Omit<StoredDecision, "workspace" | "conversation" | "thread" | "at">), at: Number(row.at),
    }));
  },
  *spaceMeeting(workspace, id) {
    const [row] = yield q("SELECT record FROM chat_agent_meetings WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && JSON.parse(String(row.record)) as StoredSpaceMeeting;
  },
  *spaceMeetingByMeet(workspace, meetId) {
    const [row] = yield q("SELECT record FROM chat_agent_meetings WHERE workspace_id = ? AND meet_id = ? ORDER BY created_at DESC LIMIT 1", workspace, meetId);
    return row && JSON.parse(String(row.record)) as StoredSpaceMeeting;
  },
  *spaceMeetingsByMessages(workspace, messages) {
    if (!messages.length) return [];
    return (yield q(`SELECT record FROM chat_agent_meetings WHERE workspace_id = ? AND poll_message_id IN (${list(messages)})`, workspace, ...messages))
      .map((row) => JSON.parse(String(row.record)) as StoredSpaceMeeting);
  },
  *spaceMeetings(workspace, conversation, thread, limit = 50) {
    const rows = thread === undefined
      ? yield q("SELECT record FROM chat_agent_meetings WHERE workspace_id = ? AND conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", workspace, conversation, limit)
      : yield q("SELECT record FROM chat_agent_meetings WHERE workspace_id = ? AND conversation_id = ? AND thread_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", workspace, conversation, thread, limit);
    return rows.map((row) => JSON.parse(String(row.record)) as StoredSpaceMeeting);
  },
  *putSpaceMeeting(entry) {
    yield q(`INSERT INTO chat_agent_meetings (workspace_id, id, conversation_id, thread_id, state, meet_id, poll_message_id, calendar_event_id, record, version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, meet_id = excluded.meet_id, poll_message_id = excluded.poll_message_id,
        calendar_event_id = excluded.calendar_event_id, record = excluded.record, version = excluded.version`,
    entry.workspace, entry.id, entry.conversation, entry.thread, entry.state, entry.meetId ?? null, entry.pollMessageId ?? null, entry.calendarEventId ?? null, JSON.stringify(entry), entry.version, entry.createdAt);
  },
  *swapSpaceMeeting(entry, expectedVersion) {
    const rows = yield q(`UPDATE chat_agent_meetings
      SET state = ?, meet_id = ?, poll_message_id = ?, calendar_event_id = ?, record = ?, version = ?
      WHERE workspace_id = ? AND id = ? AND version = ? RETURNING id`,
    entry.state, entry.meetId ?? null, entry.pollMessageId ?? null, entry.calendarEventId ?? null, JSON.stringify(entry), entry.version,
    entry.workspace, entry.id, expectedVersion);
    return rows.length > 0;
  },
  // Polls (CA7).
  *poll(workspace, id) {
    const [row] = yield q("SELECT record FROM chat_polls WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && JSON.parse(String(row.record)) as StoredPoll;
  },
  *pollsByMessages(workspace, messages) {
    if (!messages.length) return [];
    return (yield q(`SELECT record FROM chat_polls WHERE workspace_id = ? AND message_id IN (${list(messages)})`, workspace, ...messages))
      .map((row) => JSON.parse(String(row.record)) as StoredPoll);
  },
  *polls(workspace, conversation, limit = 50) {
    return (yield q("SELECT record FROM chat_polls WHERE workspace_id = ? AND conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", workspace, conversation, limit))
      .map((row) => JSON.parse(String(row.record)) as StoredPoll);
  },
  *putPoll(entry) {
    yield q(`INSERT INTO chat_polls (workspace_id, id, conversation_id, thread_id, message_id, state, anonymous, closes_at, record, version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, closes_at = excluded.closes_at, record = excluded.record, version = excluded.version`,
    entry.workspace, entry.id, entry.conversation, entry.thread ?? null, entry.messageId, entry.state, flag(entry.anonymous), entry.closesAt ?? null, JSON.stringify(entry), entry.version, entry.createdAt);
  },
  *swapPoll(entry, expectedVersion) {
    const rows = yield q(`UPDATE chat_polls SET state = ?, closes_at = ?, record = ?, version = ?
      WHERE workspace_id = ? AND id = ? AND version = ? RETURNING id`,
    entry.state, entry.closesAt ?? null, JSON.stringify(entry), entry.version, entry.workspace, entry.id, expectedVersion);
    return rows.length > 0;
  },
  *pollVotes(workspace, poll) {
    return (yield q("SELECT * FROM chat_poll_votes WHERE workspace_id = ? AND poll_id = ? ORDER BY option_index, user_id", workspace, poll))
      .map((row): StoredPollVote => ({
        workspace: String(row.workspace_id), poll: String(row.poll_id), user: String(row.user_id),
        optionIndex: Number(row.option_index), votedAt: Number(row.voted_at),
      }));
  },
  *pollVotesByPolls(workspace, polls) {
    if (!polls.length) return [];
    return (yield q(`SELECT * FROM chat_poll_votes WHERE workspace_id = ? AND poll_id IN (${list(polls)}) ORDER BY option_index, user_id`, workspace, ...polls))
      .map((row): StoredPollVote => ({
        workspace: String(row.workspace_id), poll: String(row.poll_id), user: String(row.user_id),
        optionIndex: Number(row.option_index), votedAt: Number(row.voted_at),
      }));
  },
  *replacePollVotes(workspace, poll, user, optionIndices, votedAt) {
    yield q("DELETE FROM chat_poll_votes WHERE workspace_id = ? AND poll_id = ? AND user_id = ?", workspace, poll, user);
    for (const optionIndex of optionIndices) {
      yield q("INSERT INTO chat_poll_votes (workspace_id, poll_id, user_id, option_index, voted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, poll_id, user_id, option_index) DO NOTHING",
        workspace, poll, user, optionIndex, votedAt);
    }
  },
  *putPollReceipt(workspace, poll, user) {
    const rows = yield q("INSERT INTO chat_poll_receipts (workspace_id, poll_id, user_id) VALUES (?, ?, ?) ON CONFLICT (workspace_id, poll_id, user_id) DO NOTHING RETURNING user_id",
      workspace, poll, user);
    return rows.length > 0;
  },
  *hasPollReceipt(workspace, poll, user) {
    const rows = yield q("SELECT 1 AS ok FROM chat_poll_receipts WHERE workspace_id = ? AND poll_id = ? AND user_id = ?", workspace, poll, user);
    return rows.length > 0;
  },
  *pollReceiptUsers(workspace, poll) {
    return (yield q("SELECT user_id FROM chat_poll_receipts WHERE workspace_id = ? AND poll_id = ? ORDER BY user_id", workspace, poll))
      .map((row) => String(row.user_id));
  },
  *pollReceiptCount(workspace, poll) {
    const [row] = yield q("SELECT COUNT(*) AS n FROM chat_poll_receipts WHERE workspace_id = ? AND poll_id = ?", workspace, poll);
    return row ? Number(row.n) : 0;
  },
  *pollReceiptsForUser(workspace, polls, user) {
    if (!polls.length) return [];
    return (yield q(`SELECT poll_id FROM chat_poll_receipts WHERE workspace_id = ? AND user_id = ? AND poll_id IN (${list(polls)})`, workspace, user, ...polls))
      .map((row) => String(row.poll_id));
  },
  *addPollAnonVotes(_workspace, entries) {
    for (const entry of entries) {
      yield q("INSERT INTO chat_poll_anon_votes (workspace_id, poll_id, id, option_index) VALUES (?, ?, ?, ?)",
        entry.workspace, entry.poll, entry.id, entry.optionIndex);
    }
  },
  *pollAnonVotes(workspace, poll) {
    return (yield q("SELECT * FROM chat_poll_anon_votes WHERE workspace_id = ? AND poll_id = ? ORDER BY id", workspace, poll))
      .map((row): StoredPollAnonVote => ({
        workspace: String(row.workspace_id), poll: String(row.poll_id), id: String(row.id), optionIndex: Number(row.option_index),
      }));
  },
  *pollAnonVotesByPolls(workspace, polls) {
    if (!polls.length) return [];
    return (yield q(`SELECT * FROM chat_poll_anon_votes WHERE workspace_id = ? AND poll_id IN (${list(polls)}) ORDER BY id`, workspace, ...polls))
      .map((row): StoredPollAnonVote => ({
        workspace: String(row.workspace_id), poll: String(row.poll_id), id: String(row.id), optionIndex: Number(row.option_index),
      }));
  },
  // Surveys (CA7).
  *survey(workspace, id) {
    const [row] = yield q("SELECT record FROM chat_surveys WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && JSON.parse(String(row.record)) as StoredSurvey;
  },
  *surveysByMessages(workspace, messages) {
    if (!messages.length) return [];
    return (yield q(`SELECT record FROM chat_surveys WHERE workspace_id = ? AND message_id IN (${list(messages)})`, workspace, ...messages))
      .map((row) => JSON.parse(String(row.record)) as StoredSurvey);
  },
  *surveys(workspace, conversation, limit = 50) {
    return (yield q("SELECT record FROM chat_surveys WHERE workspace_id = ? AND conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", workspace, conversation, limit))
      .map((row) => JSON.parse(String(row.record)) as StoredSurvey);
  },
  *putSurvey(entry) {
    yield q(`INSERT INTO chat_surveys (workspace_id, id, conversation_id, thread_id, message_id, state, anonymous, closes_at, record, version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, closes_at = excluded.closes_at, record = excluded.record, version = excluded.version`,
    entry.workspace, entry.id, entry.conversation, entry.thread ?? null, entry.messageId, entry.state, flag(entry.anonymous), entry.closesAt ?? null, JSON.stringify(entry), entry.version, entry.createdAt);
  },
  *swapSurvey(entry, expectedVersion) {
    const rows = yield q(`UPDATE chat_surveys SET state = ?, closes_at = ?, record = ?, version = ?
      WHERE workspace_id = ? AND id = ? AND version = ? RETURNING id`,
    entry.state, entry.closesAt ?? null, JSON.stringify(entry), entry.version, entry.workspace, entry.id, expectedVersion);
    return rows.length > 0;
  },
  *putSurveyReceipt(workspace, survey, user) {
    const rows = yield q("INSERT INTO chat_survey_receipts (workspace_id, survey_id, user_id) VALUES (?, ?, ?) ON CONFLICT (workspace_id, survey_id, user_id) DO NOTHING RETURNING user_id",
      workspace, survey, user);
    return rows.length > 0;
  },
  *hasSurveyReceipt(workspace, survey, user) {
    const rows = yield q("SELECT 1 AS ok FROM chat_survey_receipts WHERE workspace_id = ? AND survey_id = ? AND user_id = ?", workspace, survey, user);
    return rows.length > 0;
  },
  *surveyReceiptCount(workspace, survey) {
    const [row] = yield q("SELECT COUNT(*) AS n FROM chat_survey_receipts WHERE workspace_id = ? AND survey_id = ?", workspace, survey);
    return row ? Number(row.n) : 0;
  },
  *surveyReceiptsForUser(workspace, surveys, user) {
    if (!surveys.length) return [];
    return (yield q(`SELECT survey_id FROM chat_survey_receipts WHERE workspace_id = ? AND user_id = ? AND survey_id IN (${list(surveys)})`, workspace, user, ...surveys))
      .map((row) => String(row.survey_id));
  },
  *addSurveyResponse(entry) {
    yield q("INSERT INTO chat_survey_responses (workspace_id, survey_id, id, respondent_id, answers, submitted_at) VALUES (?, ?, ?, ?, ?, ?)",
      entry.workspace, entry.survey, entry.id, entry.respondent ?? null, JSON.stringify(entry.answers), entry.submittedAt ?? null);
  },
  *surveyResponses(workspace, survey) {
    return (yield q("SELECT * FROM chat_survey_responses WHERE workspace_id = ? AND survey_id = ? ORDER BY id", workspace, survey))
      .map((row): StoredSurveyResponse => ({
        workspace: String(row.workspace_id),
        survey: String(row.survey_id),
        id: String(row.id),
        ...(row.respondent_id !== null && row.respondent_id !== undefined ? { respondent: String(row.respondent_id) } : {}),
        answers: JSON.parse(String(row.answers)) as StoredSurveyAnswer[],
        ...(row.submitted_at !== null && row.submitted_at !== undefined ? { submittedAt: Number(row.submitted_at) } : {}),
      }));
  },
  *surveyResponseCounts(workspace, surveys) {
    const counts = new Map<string, number>();
    if (!surveys.length) return counts;
    const rows = yield q(`SELECT survey_id, COUNT(*) AS n FROM chat_survey_responses WHERE workspace_id = ? AND survey_id IN (${list(surveys)}) GROUP BY survey_id`, workspace, ...surveys);
    for (const row of rows) counts.set(String(row.survey_id), Number(row.n));
    return counts;
  },
  // Daily stand-ups (CA7).
  *standupConfig(workspace, conversation) {
    const [row] = yield q("SELECT * FROM chat_standups WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation);
    if (!row) return undefined;
    const cfg = JSON.parse(String(row.config)) as Omit<StoredStandupConfig, "workspace" | "conversation" | "enabled" | "version" | "updatedAt">;
    return {
      workspace: String(row.workspace_id),
      conversation: String(row.conversation_id),
      enabled: Boolean(Number(row.enabled)),
      ...cfg,
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
    };
  },
  *putStandupConfig(entry) {
    const { workspace, conversation, enabled, version, updatedAt, ...cfg } = entry;
    yield q(`INSERT INTO chat_standups (workspace_id, conversation_id, enabled, config, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET enabled = excluded.enabled, config = excluded.config, version = excluded.version, updated_at = excluded.updated_at`,
    workspace, conversation, flag(enabled), JSON.stringify(cfg), version, updatedAt);
  },
  *standupRound(workspace, id) {
    const [row] = yield q("SELECT record FROM chat_standup_rounds WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && JSON.parse(String(row.record)) as StoredStandupRound;
  },
  *standupRoundByDate(workspace, conversation, date) {
    const [row] = yield q("SELECT record FROM chat_standup_rounds WHERE workspace_id = ? AND conversation_id = ? AND date = ?", workspace, conversation, date);
    return row && JSON.parse(String(row.record)) as StoredStandupRound;
  },
  *standupRounds(workspace, conversation, limit = 20) {
    return (yield q("SELECT record FROM chat_standup_rounds WHERE workspace_id = ? AND conversation_id = ? ORDER BY date DESC, created_at DESC LIMIT ?", workspace, conversation, limit))
      .map((row) => JSON.parse(String(row.record)) as StoredStandupRound);
  },
  *putStandupRound(entry) {
    const rows = yield q(`INSERT INTO chat_standup_rounds (workspace_id, id, conversation_id, date, state, message_id, record, version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, conversation_id, date) DO NOTHING RETURNING id`,
    entry.workspace, entry.id, entry.conversation, entry.date, entry.state, entry.messageId ?? null, JSON.stringify(entry), entry.version, entry.createdAt);
    return rows.length > 0;
  },
  *swapStandupRound(entry, expectedVersion) {
    const rows = yield q(`UPDATE chat_standup_rounds SET state = ?, message_id = ?, record = ?, version = ?
      WHERE workspace_id = ? AND id = ? AND version = ? RETURNING id`,
    entry.state, entry.messageId ?? null, JSON.stringify(entry), entry.version, entry.workspace, entry.id, expectedVersion);
    return rows.length > 0;
  },
  *standupPrompts(workspace, round) {
    return (yield q("SELECT * FROM chat_standup_prompts WHERE workspace_id = ? AND round_id = ? ORDER BY user_id", workspace, round))
      .map((row): StoredStandupPrompt => {
        const parsed = row.answers !== null && row.answers !== undefined ? JSON.parse(String(row.answers)) as { answers: StoredStandupPrompt["answers"]; blockers?: string } : undefined;
        return {
          workspace: String(row.workspace_id),
          round: String(row.round_id),
          conversation: String(row.conversation_id),
          user: String(row.user_id),
          promptedAt: Number(row.prompted_at),
          ...(row.reminded_at !== null && row.reminded_at !== undefined ? { remindedAt: Number(row.reminded_at) } : {}),
          ...(row.submitted_at !== null && row.submitted_at !== undefined ? { submittedAt: Number(row.submitted_at) } : {}),
          ...(parsed?.answers ? { answers: parsed.answers } : {}),
          ...(parsed?.blockers ? { blockers: parsed.blockers } : {}),
        };
      });
  },
  *standupPrompt(workspace, round, user) {
    const [row] = yield q("SELECT * FROM chat_standup_prompts WHERE workspace_id = ? AND round_id = ? AND user_id = ?", workspace, round, user);
    if (!row) return undefined;
    const parsed = row.answers !== null && row.answers !== undefined ? JSON.parse(String(row.answers)) as { answers: StoredStandupPrompt["answers"]; blockers?: string } : undefined;
    return {
      workspace: String(row.workspace_id),
      round: String(row.round_id),
      conversation: String(row.conversation_id),
      user: String(row.user_id),
      promptedAt: Number(row.prompted_at),
      ...(row.reminded_at !== null && row.reminded_at !== undefined ? { remindedAt: Number(row.reminded_at) } : {}),
      ...(row.submitted_at !== null && row.submitted_at !== undefined ? { submittedAt: Number(row.submitted_at) } : {}),
      ...(parsed?.answers ? { answers: parsed.answers } : {}),
      ...(parsed?.blockers ? { blockers: parsed.blockers } : {}),
    };
  },
  *putStandupPrompt(entry) {
    const payload = entry.answers || entry.blockers ? JSON.stringify({ answers: entry.answers ?? [], ...(entry.blockers ? { blockers: entry.blockers } : {}) }) : null;
    yield q(`INSERT INTO chat_standup_prompts (workspace_id, round_id, user_id, conversation_id, prompted_at, reminded_at, submitted_at, answers)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, round_id, user_id) DO UPDATE SET reminded_at = excluded.reminded_at, submitted_at = excluded.submitted_at, answers = excluded.answers`,
    entry.workspace, entry.round, entry.user, entry.conversation, entry.promptedAt, entry.remindedAt ?? null, entry.submittedAt ?? null, payload);
  },
  *markStandupReminded(workspace, round, user, at) {
    const rows = yield q(`UPDATE chat_standup_prompts SET reminded_at = ?
      WHERE workspace_id = ? AND round_id = ? AND user_id = ? AND reminded_at IS NULL AND submitted_at IS NULL RETURNING user_id`,
    at, workspace, round, user);
    return rows.length > 0;
  },
  *digests(workspace, conversation, reader, limit) {
    return (yield q("SELECT * FROM chat_agent_digests WHERE workspace_id = ? AND conversation_id = ? AND reader_id = ? ORDER BY at DESC, id DESC LIMIT ?", workspace, conversation, reader, limit))
      .map((row): StoredDigest => ({
        workspace: String(row.workspace_id), conversation: String(row.conversation_id), id: String(row.id), reader: String(row.reader_id), period: String(row.period),
        ...(JSON.parse(String(row.record)) as Omit<StoredDigest, "workspace" | "conversation" | "id" | "reader" | "period" | "at">), at: Number(row.at),
      }));
  },
  *putTodoReminder(entry) {
    const rows = yield q(`INSERT INTO chat_agent_todo_reminders (workspace_id, conversation_id, todo_id, kind, due_key, owner_id, message_id, thread_id, sent_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, todo_id, kind, due_key) DO NOTHING RETURNING todo_id`,
      entry.workspace, entry.conversation, entry.todo, entry.kind, entry.dueKey, entry.owner, entry.message ?? null, entry.thread ?? null, entry.sentAt);
    return rows.length > 0;
  },
  *todoReminder(workspace, todo, kind, dueKey) {
    const [row] = yield q("SELECT * FROM chat_agent_todo_reminders WHERE workspace_id = ? AND todo_id = ? AND kind = ? AND due_key = ?",
      workspace, todo, kind, dueKey);
    return row && todoReminderRow(row);
  },
  *todoReminderByMessage(workspace, message) {
    const [row] = yield q("SELECT * FROM chat_agent_todo_reminders WHERE workspace_id = ? AND message_id = ?", workspace, message);
    return row && todoReminderRow(row);
  },
  *todoRemindersByMessages(workspace, messages) {
    if (!messages.length) return [];
    return (yield q(`SELECT * FROM chat_agent_todo_reminders WHERE workspace_id = ? AND message_id IN (${list(messages)}) ORDER BY sent_at, todo_id`, workspace, ...messages)).map(todoReminderRow);
  },
  *todoRemindersInThread(workspace, conversation, thread) {
    return (yield q("SELECT * FROM chat_agent_todo_reminders WHERE workspace_id = ? AND conversation_id = ? AND thread_id = ? ORDER BY sent_at, todo_id", workspace, conversation, thread)).map(todoReminderRow);
  },
  *todoPreference(workspace, conversation, user) {
    const [row] = yield q("SELECT * FROM chat_space_todo_prefs WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?", workspace, conversation, user);
    return row && todoPreferenceRow(row);
  },
  *putTodoPreference(entry) {
    yield q(`INSERT INTO chat_space_todo_prefs (workspace_id, conversation_id, user_id, remind_in_private, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, user_id) DO UPDATE SET remind_in_private = excluded.remind_in_private, updated_at = excluded.updated_at`,
      entry.workspace, entry.conversation, entry.user, flag(entry.remindInPrivate), entry.updatedAt);
  },
  *putTodoWeekly(entry) {
    const rows = yield q(`INSERT INTO chat_agent_todo_weekly (workspace_id, conversation_id, period, message_id, sent_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, conversation_id, period) DO NOTHING RETURNING period`,
      entry.workspace, entry.conversation, entry.period, entry.message ?? null, entry.sentAt);
    return rows.length > 0;
  },
  *todoWeeklies(workspace, conversation, limit) {
    return (yield q("SELECT * FROM chat_agent_todo_weekly WHERE workspace_id = ? AND conversation_id = ? ORDER BY sent_at DESC, period DESC LIMIT ?", workspace, conversation, limit)).map(todoWeeklyRow);
  },
  *spaceAgent(workspace, conversation) {
    const [row] = yield q("SELECT * FROM chat_space_agents WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation);
    return row && spaceAgentRow(row);
  },
  *spaceAgents(workspace, conversations) {
    if (!conversations.length) return [];
    return (yield q(`SELECT * FROM chat_space_agents WHERE workspace_id = ? AND conversation_id IN (${list(conversations)}) ORDER BY conversation_id`, workspace, ...conversations)).map(spaceAgentRow);
  },
  *spaceAgentByDelegation(workspace, delegation) {
    const [row] = yield q("SELECT * FROM chat_space_agents WHERE workspace_id = ? AND delegation_id = ?", workspace, delegation);
    return row && spaceAgentRow(row);
  },
  *spaceAgentsAppointedBy(workspace, user) {
    return (yield q("SELECT * FROM chat_space_agents WHERE workspace_id = ? AND appointed_by = ? AND delegation_id IS NOT NULL ORDER BY conversation_id", workspace, user)).map(spaceAgentRow);
  },
  *putSpaceAgent(entry) {
    const { workspace, conversation, delegation, mode, revision, changedAt, appointedBy, ...record } = entry;
    yield q(`INSERT INTO chat_space_agents (workspace_id, conversation_id, delegation_id, agent_id, appointed_by, mode, record, revision, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET delegation_id = excluded.delegation_id, agent_id = excluded.agent_id, appointed_by = excluded.appointed_by,
        mode = excluded.mode, record = excluded.record, revision = excluded.revision, changed_at = excluded.changed_at`,
    workspace, conversation, delegation, record.agent?.id, appointedBy, mode, JSON.stringify(record satisfies SpaceAgentRecord), revision, changedAt);
  },
  *putUnprompted(entry) {
    yield q("INSERT INTO chat_agent_unprompted (workspace_id, message_id, conversation_id, thread_id, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, message_id) DO NOTHING",
      entry.workspace, entry.message, entry.conversation, entry.thread, entry.at);
  },
  *unprompted(workspace, conversation, since) {
    return (yield q("SELECT * FROM chat_agent_unprompted WHERE workspace_id = ? AND conversation_id = ? AND at >= ? ORDER BY at, message_id", workspace, conversation, since)).map(unpromptedRow);
  },
  *forgetAnswerRecords(workspace, conversation, messages) {
    if (messages && !messages.length) return [];
    const ids = [...(messages ?? [])];
    const only = (column: string) => messages ? ` AND ${column} IN (${list(ids)})` : "";
    yield q(`DELETE FROM chat_thread_resolutions WHERE workspace_id = ? AND conversation_id = ?${only("thread_id")}`, workspace, conversation, ...ids);
    yield q(`DELETE FROM chat_agent_feedback WHERE workspace_id = ? AND conversation_id = ?${only("message_id")}`, workspace, conversation, ...ids);
    const removed = (yield q(`DELETE FROM chat_agent_faq WHERE workspace_id = ? AND conversation_id = ?${only("thread_id")} RETURNING id`, workspace, conversation, ...ids))
      .map((row) => String(row.id));
    // An entry copied from a reply goes with the reply; the reply is kept in the entry's record, read here.
    if (messages) {
      const copied = (yield q("SELECT id, record FROM chat_agent_faq WHERE workspace_id = ? AND conversation_id = ?", workspace, conversation))
        .filter((row) => { const source = (JSON.parse(String(row.record)) as StoredFaq).source; return source !== undefined && ids.includes(source); }).map((row) => String(row.id));
      if (copied.length) yield q(`DELETE FROM chat_agent_faq WHERE workspace_id = ? AND id IN (${list(copied)})`, workspace, ...copied);
      removed.push(...copied);
    }
    return removed.sort();
  },
  *releaseUnprompted(workspace, message) {
    yield q("DELETE FROM chat_agent_unprompted WHERE workspace_id = ? AND message_id = ?", workspace, message);
  },
  *forgetUnprompted(workspace, before) {
    return (yield q("DELETE FROM chat_agent_unprompted WHERE workspace_id = ? AND at < ? RETURNING message_id", workspace, before)).length;
  },
  *incomingRule(workspace, address) {
    const [row] = yield q("SELECT rule_json FROM chat_forward_rules WHERE workspace_id = ? AND incoming_channel = ?", workspace, JSON.stringify([address.installation, address.conversation]));
    return row && JSON.parse(String(row.rule_json)) as StoredForwardRule;
  },
  *forwardingRule(workspace, id) {
    const [row] = yield q("SELECT rule_json FROM chat_forward_rules WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && JSON.parse(String(row.rule_json)) as StoredForwardRule;
  },
  *forwardingSources(workspace, conversations) {
    if (!conversations.length) return [];
    const rows = yield q(`SELECT DISTINCT conversation_id FROM chat_forward_rules
      WHERE workspace_id = ? AND removed = 0 AND conversation_id IN (${list(conversations)})`, workspace, ...conversations);
    return rows.map(row => String(row.conversation_id));
  },
  *forwardingRules(workspace, conversation, after, limit) {
    const where = ["workspace_id = ?", "removed = 0", "id > ?"];
    const args: (string | number)[] = [workspace, after];
    if (conversation !== undefined) { where.push("conversation_id = ?"); args.push(conversation); }
    const rows = yield q(`SELECT rule_json FROM chat_forward_rules WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`, ...args, limit);
    return rows.map(row => JSON.parse(String(row.rule_json)) as StoredForwardRule);
  },
  *putForwardingRule(entry) {
    yield q(`INSERT INTO chat_forward_rules (workspace_id, id, conversation_id, removed, rule_json, incoming_channel) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET removed = excluded.removed, rule_json = excluded.rule_json, incoming_channel = excluded.incoming_channel`,
      entry.workspace, entry.rule.id, entry.rule.source.conversation, entry.removed ? 1 : 0, JSON.stringify(entry), entry.incoming && !entry.removed ? JSON.stringify([entry.incoming.installation, entry.incoming.conversation]) : null);
  },
  *conversation(workspace, id) {
    const [row] = yield q("SELECT * FROM chat_conversations WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && conversationRow(row);
  },
  *activeConversations(workspace, user) {
    return (yield q(`SELECT c.* FROM chat_conversations c
      JOIN chat_members m ON m.workspace_id = c.workspace_id AND m.conversation_id = c.id
      WHERE m.workspace_id = ? AND m.user_id = ? AND m.state = 'active' AND c.deleted_at IS NULL`, workspace, user)).map(conversationRow);
  },
  *conversationByRoom(workspace, room) {
    const [row] = yield q("SELECT * FROM chat_conversations WHERE workspace_id = ? AND room_id = ?", workspace, room);
    return row && conversationRow(row);
  },
  *direct(workspace, key) {
    const [row] = yield q("SELECT * FROM chat_conversations WHERE workspace_id = ? AND direct_key = ?", workspace, key);
    return row && conversationRow(row);
  },
  *putConversation(entry) {
    yield q(`INSERT INTO chat_conversations (workspace_id, id, kind, name, description, avatar_key, room_id, allows_guests, discoverable, settings, direct_key, created_by, created_at,
        changed_at, last_position, last_activity_at, deleted_at, version, encrypted, history_enabled, ephemeral_config, ephemeral_ended_at, ephemeral_ended_by, owner_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, name = excluded.name, description = excluded.description, avatar_key = excluded.avatar_key, room_id = excluded.room_id,
        allows_guests = excluded.allows_guests, discoverable = excluded.discoverable, settings = excluded.settings, direct_key = excluded.direct_key,
        changed_at = excluded.changed_at, last_position = excluded.last_position, last_activity_at = excluded.last_activity_at, deleted_at = excluded.deleted_at,
        version = excluded.version, encrypted = excluded.encrypted, history_enabled = excluded.history_enabled,
        ephemeral_config = excluded.ephemeral_config, ephemeral_ended_at = excluded.ephemeral_ended_at, ephemeral_ended_by = excluded.ephemeral_ended_by`,
    entry.workspace, entry.id, entry.kind, entry.name, entry.description, entry.avatarKey, entry.room, entry.allowsGuests, entry.discoverable, JSON.stringify(entry.settings),
    entry.directKey, entry.createdBy, entry.createdAt, entry.changedAt, entry.lastPosition, entry.lastActivityAt, entry.deletedAt, entry.version, entry.encrypted,
    entry.historyEnabled ?? true, json(entry.ephemeralConfig), entry.ephemeralEndedAt, entry.ephemeralEndedBy, entry.ownerId);
  },
  *setHuddle(workspace, id, call) {
    yield q("UPDATE chat_conversations SET active_huddle = ? WHERE workspace_id = ? AND id = ?", call, workspace, id);
  },
  *setOwner(workspace, id, ownerId) {
    yield q("UPDATE chat_conversations SET owner_id = ?, version = version + 1 WHERE workspace_id = ? AND id = ?", ownerId, workspace, id);
  },
  *setDepartment(workspace, id, department) {
    yield q("UPDATE chat_conversations SET department_id = ? WHERE workspace_id = ? AND id = ?", department, workspace, id);
  },
  *discoverable(workspace) {
    return (yield q(`SELECT * FROM chat_conversations WHERE workspace_id = ? AND kind = 'space' AND discoverable = 1 AND allows_guests = 0 AND deleted_at IS NULL
      ORDER BY name, id`, workspace)).map(conversationRow);
  },
  *allConversations(workspace, limit, after) {
    return (yield after === undefined
      ? q("SELECT * FROM chat_conversations WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY id LIMIT ?", workspace, limit)
      : q("SELECT * FROM chat_conversations WHERE workspace_id = ? AND deleted_at IS NULL AND id > ? ORDER BY id LIMIT ?", workspace, after, limit)).map(conversationRow);
  },
  *workspaces() {
    return (yield q("SELECT DISTINCT workspace_id FROM chat_conversations ORDER BY workspace_id")).map((row) => String(row.workspace_id));
  },
  *member(workspace, conversation, user) {
    const [row] = yield q("SELECT * FROM chat_members WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?", workspace, conversation, user);
    return row && memberRow(row);
  },
  *conversationMembership(workspace, conversation, user) {
    const [row] = yield q(`${conversationMemberSelect} WHERE c.workspace_id = ? AND c.id = ? AND m.user_id = ?`, workspace, conversation, user);
    return row && conversationMemberRow(row);
  },
  *commonConversations(workspace, user, other, guest, after, limit) {
    const cursor = after ? " AND (c.last_activity_at < ? OR (c.last_activity_at = ? AND c.id > ?))" : "";
    const rows = yield q(`SELECT c.id, c.name, c.avatar_key, c.last_activity_at FROM chat_members m
      JOIN chat_conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
      JOIN chat_members peer ON peer.workspace_id = m.workspace_id AND peer.conversation_id = m.conversation_id
      WHERE m.workspace_id = ? AND m.user_id = ? AND m.state = 'active' AND peer.user_id = ? AND peer.state = 'active'
        AND c.deleted_at IS NULL AND c.kind IN ('group', 'space')${guest ? " AND c.allows_guests = 1" : ""}${cursor}
      ORDER BY c.last_activity_at DESC, c.id LIMIT ?`,
      workspace, user, other, ...(after ? [after.lastActivityAt, after.lastActivityAt, after.id] : []), limit);
    return rows.map(row => ({
      id: String(row.id), name: String(row.name), lastActivityAt: Number(row.last_activity_at),
      ...(row.avatar_key ? { avatarKey: String(row.avatar_key) } : {}),
    }));
  },
  *avatarMemberIds(workspace, ids, offset, limit) {
    const result = new Map<string, string[]>();
    if (!ids.length) return result;
    // Limit each room separately, keeping a single round trip even for a full page.
    const select = `SELECT * FROM (SELECT conversation_id, user_id, added_at FROM chat_members
      WHERE workspace_id = ? AND conversation_id = ? AND state = 'active'
      ORDER BY added_at, user_id LIMIT ? OFFSET ?) AS members`;
    const rows = yield q(ids.map(() => select).join(" UNION ALL ") + " ORDER BY conversation_id, added_at, user_id",
      ...ids.flatMap(id => [workspace, id, limit, offset]));
    for (const id of ids) result.set(id, []);
    for (const row of rows) result.get(String(row.conversation_id))!.push(String(row.user_id));
    return result;
  },
  *activeConversationMemberships(workspace, user, ids) {
    if (ids && !ids.length) return [];
    const selection = ids ? ` AND c.id IN (${list(ids)})` : "";
    const rows = yield q(`${conversationMemberSelect}
      WHERE m.workspace_id = ? AND m.user_id = ? AND m.state = 'active' AND c.deleted_at IS NULL${selection}`, workspace, user, ...(ids ?? []));
    return rows.map(conversationMemberRow);
  },
  *members(workspace, conversation) {
    return (yield q("SELECT * FROM chat_members WHERE workspace_id = ? AND conversation_id = ? ORDER BY added_at, user_id", workspace, conversation)).map(memberRow);
  },
  *activeMemberIds(workspace, conversation, inJoinOrder, limit) {
    const order = inJoinOrder ? " ORDER BY added_at, user_id" : "";
    const rows = yield q(`SELECT user_id FROM chat_members WHERE workspace_id = ? AND conversation_id = ? AND state = 'active'${order}${limit === undefined ? "" : " LIMIT ?"}`,
      workspace, conversation, ...(limit === undefined ? [] : [limit]));
    return rows.map(row => String(row.user_id));
  },
  *readerRoles(workspace, conversation, users) {
    const roles = new Map<string, StoredMember["role"]>();
    for (let i = 0; i < users.length; i += 500) {
      const batch = users.slice(i, i + 500);
      const rows = yield q(`SELECT user_id, role FROM chat_members WHERE workspace_id = ? AND conversation_id = ?
        AND state = 'active' AND user_id IN (${list(batch)})`, workspace, conversation, ...batch);
      for (const row of rows) roles.set(String(row.user_id), row.role as StoredMember["role"]);
    }
    return roles;
  },
  *projectionMembers(workspace, conversation, selected) {
    const wanted = selected && new Set(selected);
    // Large follower/mention lists use the room scan, keeping SQL parameters and cached statement shapes bounded.
    const users = wanted && wanted.size <= 100 ? [...wanted] : undefined;
    const filters = ["notify = 'all' AND muted = 0"];
    if (users?.length) filters.push(`user_id IN (${list(users)})`);
    const selection = users ? ` AND (${filters.join(" OR ")})` : "";
    const rows = yield q(`SELECT user_id, notify, muted, paused_until FROM chat_members WHERE workspace_id = ? AND conversation_id = ? AND state = 'active'${selection}`, workspace, conversation, ...(users ?? []));
    const candidates = wanted && !users ? rows.filter(row => wanted.has(String(row.user_id)) || (row.notify === "all" && !Number(row.muted))) : rows;
    return candidates.map(row => ({ user: String(row.user_id), notify: row.notify as StoredMember["notify"], muted: Boolean(Number(row.muted)), ...(row.paused_until != null ? { conversationPausedUntil: Number(row.paused_until) } : {}) }));
  },
  *memberships(workspace, user) {
    return (yield q("SELECT * FROM chat_members WHERE workspace_id = ? AND user_id = ? ORDER BY conversation_id", workspace, user)).map(memberRow);
  },
  *putMember(entry) {
    yield q(`INSERT INTO chat_members (workspace_id, conversation_id, user_id, role, state, first_position, history, added_by, added_at, notify, muted, paused_until, starred, pinned_at, cleared_before_position, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, user_id) DO UPDATE SET role = excluded.role, state = excluded.state, first_position = excluded.first_position,
        history = excluded.history, added_by = excluded.added_by, added_at = excluded.added_at, notify = excluded.notify, muted = excluded.muted, paused_until = excluded.paused_until,
        starred = excluded.starred, pinned_at = excluded.pinned_at, cleared_before_position = excluded.cleared_before_position, changed_at = excluded.changed_at`,
    entry.workspace, entry.conversation, entry.user, entry.role, entry.state, entry.firstPosition, JSON.stringify(entry.history), entry.addedBy, entry.addedAt,
    entry.notify, entry.muted, entry.conversationPausedUntil, entry.starred, entry.pinnedAt, entry.clearedBeforePosition ?? 0, entry.changedAt);
  },
  *nextPosition(workspace) {
    const [row] = yield advancePosition(workspace);
    return Number(row.value);
  },
  *message(workspace, id) {
    const [row] = yield q("SELECT * FROM chat_messages WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && messageRow(row);
  },
  *messageByEvent(workspace, eventId) {
    const [row] = yield q("SELECT * FROM chat_messages WHERE workspace_id = ? AND event_id = ?", workspace, eventId);
    return row && messageRow(row);
  },
  *hasMessage(workspace, id, eventId) {
    const rows = yield q(`SELECT 1 FROM chat_messages WHERE workspace_id = ? AND id = ?
      UNION ALL SELECT 1 FROM chat_messages WHERE workspace_id = ? AND event_id = ? LIMIT 1`, workspace, id, workspace, eventId);
    return rows.length > 0;
  },
  *messagesById(workspace, ids) {
    if (!ids.length) return [];
    return (yield q(`SELECT * FROM chat_messages WHERE workspace_id = ? AND id IN (${list(ids)}) ORDER BY position`, workspace, ...ids)).map(messageRow);
  },
  *messagesByEvents(workspace, eventIds, source) {
    if (!eventIds.length) return [];
    // Resolve edits and transcripts through their provider target. Both lookups have a
    // (workspace_id, event_id) index, unlike searching every message's nullable edit_event.
    if (source === "builtin") return (yield q(`SELECT m.* FROM chat_provider_events e JOIN chat_messages m
      ON m.workspace_id = e.workspace_id AND m.event_id = COALESCE(e.target_event_id, e.event_id)
      WHERE e.workspace_id = ? AND e.event_id IN (${list(eventIds)}) AND e.redacted_at IS NULL
        AND e.event_id = COALESCE(m.edit_event, m.event_id) ORDER BY m.position`,
      workspace, ...eventIds)).map(messageRow);
    return (yield q(`SELECT * FROM chat_messages WHERE workspace_id = ? AND (event_id IN (${list(eventIds)}) OR edit_event IN (${list(eventIds)})) ORDER BY position`,
      workspace, ...eventIds, ...eventIds)).map(messageRow);
  },
  *editState(workspace, id) {
    const [row] = yield q("SELECT retaining, pending_edits FROM chat_messages WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && { retaining: Boolean(Number(row.retaining)), pending: JSON.parse(String(row.pending_edits)) as string[] };
  },
  *putEditState(workspace, id, state) {
    yield q("UPDATE chat_messages SET retaining = ?, pending_edits = ? WHERE workspace_id = ? AND id = ?",
      flag(state.retaining), JSON.stringify(state.pending), workspace, id);
  },
  *appendPlainMessage(entry, at) {
    const [row] = yield advancePosition(entry.workspace);
    const position = Number(row.value);
    const writes = plainMessageWrites({ ...entry, position }, at);
    yield writes.message;
    yield writes.activity;
    yield writes.read;
    yield writes.notifications;
    return position;
  },
  *putMessage(entry) {
    yield writeMessages([entry]);
    yield q("DELETE FROM chat_mentions WHERE workspace_id = ? AND message_id = ?", entry.workspace, entry.id);
    for (const user of new Set(entry.mentions)) {
      yield q("INSERT INTO chat_mentions (workspace_id, message_id, user_id, conversation_id, position) VALUES (?, ?, ?, ?, ?)", entry.workspace, entry.id, user, entry.conversation, entry.position);
    }
    yield q("DELETE FROM chat_files WHERE workspace_id = ? AND message_id = ?", entry.workspace, entry.id);
    for (const file of new Set(entry.files)) {
      yield q("INSERT INTO chat_files (workspace_id, message_id, file_id, conversation_id, position) VALUES (?, ?, ?, ?, ?)", entry.workspace, entry.id, file, entry.conversation, entry.position);
    }
    if (entry.removedAt !== undefined) {
      yield q("DELETE FROM chat_reactions WHERE workspace_id = ? AND message_id = ?", entry.workspace, entry.id);
      yield q("DELETE FROM chat_notifications WHERE workspace_id = ? AND message_id = ?", entry.workspace, entry.id);
    }
  },
  *deleteMessages(workspace, ids) {
    if (!ids.length) return [];
    for (const table of ["chat_mentions", "chat_mention_holds", "chat_files", "chat_reactions", "chat_notifications", "chat_agent_feedback"]) {
      yield q(`DELETE FROM ${table} WHERE workspace_id = ? AND message_id IN (${list(ids)})`, workspace, ...ids);
    }
    // A thread's resolution and frequent questions go with its root.
    for (const table of ["chat_thread_resolutions", "chat_agent_faq"]) yield q(`DELETE FROM ${table} WHERE workspace_id = ? AND thread_id IN (${list(ids)})`, workspace, ...ids);
    return (yield q(`DELETE FROM chat_messages WHERE workspace_id = ? AND id IN (${list(ids)}) RETURNING *`, workspace, ...ids)).map(messageRow);
  },
  *timeline(workspace, conversation, { thread, from, before, after, author, limit, order, now }) {
    // Seek to the tighter lower bound. Giving SQLite both can make it scan from the
    // member's first visible position even when the client is catching up near the tail.
    const seekAfter = after !== undefined && after >= from;
    const where = ["workspace_id = ?", "conversation_id = ?", "thread_id = ?", seekAfter ? "position > ?" : "position >= ?"];
    const values: unknown[] = [workspace, conversation, thread, seekAfter ? after : from];
    if (author !== undefined) { where.push("sender = ? AND app IS NULL AND notice IS NULL AND removed_at IS NULL"); values.push(author); }
    if (before !== undefined) { where.push("position < ?"); values.push(before); }
    if (now !== undefined) { where.push("(expires_at IS NULL OR expires_at > ?)"); values.push(now); }
    return (yield q(`SELECT * FROM chat_messages WHERE ${where.join(" AND ")} ORDER BY position ${order === "asc" ? "ASC" : "DESC"} LIMIT ?`, ...values, limit)).map(messageRow);
  },
  *threadRoots(workspace, user, conversation, from, now, options, limit) {
    // Page after grouping. Applying the boundary to individual replies would repeat a busy thread on every page.
    const followed = options.followedFirst || options.followedOnly;
    const rows = yield q(`WITH latest AS (
      SELECT m.thread_id, MAX(m.position) AS last_position FROM chat_messages m
      ${options.unreadOnly ? "LEFT JOIN chat_reads r ON r.workspace_id = m.workspace_id AND r.conversation_id = m.conversation_id AND r.thread_id = m.thread_id AND r.user_id = ?" : ""}
      WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.thread_id > '' AND +m.position >= ?
        AND m.removed_at IS NULL AND m.notice IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?)
      GROUP BY m.thread_id
      ${options.unreadOnly ? "HAVING MAX(CASE WHEN m.position > COALESCE(r.position, 0) AND (COALESCE(r.marked_unread, 0) = 1 OR m.app IS NOT NULL OR m.sender <> ?) THEN 1 ELSE 0 END) = 1" : ""}
    )
    SELECT root.*, l.last_position FROM latest l CROSS JOIN chat_messages root
    ${followed ? "LEFT JOIN chat_follows f ON f.workspace_id = root.workspace_id AND f.conversation_id = root.conversation_id AND f.thread_id = root.id AND f.user_id = ?" : ""}
    ${options.resolution ? "LEFT JOIN chat_thread_resolutions s ON s.workspace_id = root.workspace_id AND s.conversation_id = root.conversation_id AND s.thread_id = root.id" : ""}
    WHERE root.id = l.thread_id AND root.workspace_id = ? AND root.conversation_id = ? AND ${visibleThreadRoot("?", "?")}
      ${options.resolution ? options.resolution === "open" ? "AND s.thread_id IS NULL" : "AND s.thread_id IS NOT NULL" : ""}
      ${options.followedOnly ? "AND f.following = 1" : ""}
      ${options.before !== undefined ? "AND l.last_position < ?" : ""}
    ORDER BY ${options.followedFirst ? "COALESCE(f.following, 0) DESC," : ""} l.last_position DESC LIMIT ?`,
    ...(options.unreadOnly ? [user] : []), workspace, conversation, from, now, ...(options.unreadOnly ? [user] : []),
    ...(followed ? [user] : []), workspace, conversation, from, now, ...(options.before !== undefined ? [options.before] : []), limit);
    if (!options.includeLatestReply || !rows.length) return rows.map(messageRow);
    // Only load bodies for this page, using the same reply positions that determined its order.
    const replies = yield q(`SELECT * FROM chat_messages WHERE workspace_id = ? AND conversation_id = ? AND position IN (${list(rows)})
      AND removed_at IS NULL AND notice IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      workspace, conversation, ...rows.map(row => row.last_position), now);
    const latest = new Map(replies.map(row => [row.thread_id, messageRow(row)]));
    return rows.map(row => ({ ...messageRow(row), latestReply: latest.get(row.id) }));
  },
  *threads(workspace, conversation, roots, from, now) {
    if (!roots.length) return [];
    const scope = `workspace_id = ? AND conversation_id = ? AND thread_id IN (${list(roots)}) AND removed_at IS NULL AND position >= ?${now !== undefined ? " AND (expires_at IS NULL OR expires_at > ?)" : ""}`;
    const args = [workspace, conversation, ...roots, from, ...(now !== undefined ? [now] : [])];
    const totals = yield q(`SELECT thread_id, COUNT(*) AS replies, MAX(position) AS last_position FROM chat_messages WHERE ${scope} GROUP BY thread_id`, ...args);
    if (!totals.length) return [];
    const senders = yield q(`SELECT thread_id, sender, MAX(position) AS latest FROM chat_messages WHERE ${scope} AND app IS NULL GROUP BY thread_id, sender`, ...args);
    const last = yield q(`SELECT thread_id, sent_at FROM chat_messages WHERE workspace_id = ? AND conversation_id = ? AND position IN (${list(totals)})`,
      workspace, conversation, ...totals.map((row) => Number(row.last_position)));
    return roots.flatMap((root) => {
      const total = totals.find((row) => row.thread_id === root);
      return total ? [threadStats(root, total, senders, last)] : [];
    });
  },
  *threadDetails(workspace, user, roots, now) {
    if (!roots.length) return { threads: [], unread: [], follows: [], resolutions: [] };
    // Keep each floor with its root. Explicit room/thread pairs also give PostgreSQL a narrow timeline
    // index range per root even when nearly every message belongs to the main timeline.
    const page = `WITH page(conversation_id, thread_id, first_position) AS (VALUES ${roots.map(() => "(?, ?, CAST(? AS BIGINT))").join(", ")})`;
    const values = roots.flatMap(({ conversation, root, from }) => [conversation, root, from]);
    const replies = `FROM page p JOIN chat_messages m ON m.conversation_id = p.conversation_id AND m.thread_id = p.thread_id AND m.position >= p.first_position`;
    const pairs = roots.map(() => "(m.conversation_id = ? AND m.thread_id = ?)").join(" OR ");
    const visible = `m.workspace_id = ? AND (${pairs}) AND m.removed_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?)`;
    const scope = [workspace, ...roots.flatMap(({ conversation, root }) => [conversation, root]), now];
    const unseen = `m.notice IS NULL AND m.position > COALESCE(r.position, 0) AND (COALESCE(r.marked_unread, 0) = 1 OR m.app IS NOT NULL OR m.sender <> ?)`;
    const rows = yield q(`${page}, totals AS (
      SELECT m.thread_id, COUNT(*) AS replies, MAX(m.position) AS last_position,
        SUM(CASE WHEN ${unseen} THEN 1 ELSE 0 END) AS unread,
        SUM(CASE WHEN ${unseen} AND ${mentionsUser("?")} THEN 1 ELSE 0 END) AS mentions
      ${replies}
      LEFT JOIN chat_reads r ON r.workspace_id = m.workspace_id AND r.conversation_id = m.conversation_id AND r.user_id = ? AND r.thread_id = m.thread_id
      WHERE ${visible} GROUP BY m.thread_id
    )
    SELECT p.thread_id, t.replies, t.last_position, t.unread, t.mentions, f.following, f.at AS followed_at, s.resolved_by, s.at AS resolved_at
    FROM page p LEFT JOIN totals t ON t.thread_id = p.thread_id
    LEFT JOIN chat_follows f ON f.workspace_id = ? AND f.conversation_id = p.conversation_id AND f.thread_id = p.thread_id AND f.user_id = ?
    LEFT JOIN chat_thread_resolutions s ON s.workspace_id = ? AND s.conversation_id = p.conversation_id AND s.thread_id = p.thread_id`,
    ...values, user, user, user, user, user, ...scope, workspace, user, workspace);
    const active = rows.filter((row) => row.replies);
    const senders = active.length ? yield q(`${page} SELECT m.thread_id, m.sender, MAX(m.position) AS latest ${replies}
      WHERE ${visible} AND m.app IS NULL GROUP BY m.thread_id, m.sender`, ...values, ...scope) : [];
    const last = active.length ? yield q(`SELECT thread_id, sent_at FROM chat_messages WHERE workspace_id = ? AND position IN (${list(active)})`,
      workspace, ...active.map((row) => Number(row.last_position))) : [];
    const byRoot = new Map(rows.map((row) => [row.thread_id, row]));
    const threads = [], unread = [], follows = [], resolutions = [];
    for (const { conversation, root } of roots) {
      const row = byRoot.get(root)!;
      if (row.replies) threads.push(threadStats(root, row, senders, last));
      unread.push({ root, unread: Number(row.unread ?? 0), mentions: Number(row.mentions ?? 0) });
      if (row.following != null) follows.push({ workspace, conversation, thread: root, user, following: Boolean(Number(row.following)), at: Number(row.followed_at) });
      if (row.resolved_by != null) resolutions.push({ workspace, conversation, thread: root, by: String(row.resolved_by), at: Number(row.resolved_at) });
    }
    return { threads, unread, follows, resolutions };
  },
  *conversationDetails(workspace, user, ids, now, includeMembers = true) {
    const details = new Map<string, ConversationDetails>();
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      const selection = list(batch);
      for (const id of batch) details.set(id, { members: [] });
      if (includeMembers) {
        // Former members' posts stay collapsed without adding them back to the current roster.
        const members = yield q(`SELECT conversation_id, user_id, state FROM chat_members
          WHERE workspace_id = ? AND conversation_id IN (${selection})
            AND (state = 'active' OR user_id IN (SELECT blocked_peer FROM chat_members
              WHERE workspace_id = ? AND user_id = ? AND blocked_peer IS NOT NULL))
          ORDER BY conversation_id, added_at, user_id`, workspace, ...batch, workspace, user);
        for (const row of members) {
          const detail = details.get(String(row.conversation_id))!;
          if (row.state === "active") detail.members.push(String(row.user_id));
          else (detail.formerBlocked ??= []).push(String(row.user_id));
        }
      }
      const reads = yield q(`SELECT * FROM chat_reads WHERE workspace_id = ? AND user_id = ? AND thread_id = ''
        AND conversation_id IN (${selection})`, workspace, user, ...batch);
      for (const row of reads) {
        const detail = details.get(String(row.conversation_id));
        if (detail) detail.read = readRow(row);
      }
      const threaded = yield q(`SELECT cm.conversation_id FROM chat_members cm
        WHERE cm.workspace_id = ? AND cm.user_id = ? AND cm.state = 'active' AND cm.conversation_id IN (${selection})
          AND ${hasVisibleThreads("?")}`, workspace, user, ...batch, now, now);
      for (const row of threaded) details.get(String(row.conversation_id))!.hasThreads = true;
      // Seek into each timeline once. Ranking the entire history makes the cost grow with room age.
      const previews = yield q(`SELECT * FROM chat_messages WHERE workspace_id = ? AND id IN (
        SELECT (${lastPreview("?")})
        FROM chat_members cm WHERE cm.workspace_id = ? AND cm.user_id = ? AND cm.state = 'active'
          AND cm.conversation_id IN (${selection}))`, workspace, now, workspace, user, ...batch);
      for (const row of previews) {
        const detail = details.get(String(row.conversation_id));
        if (detail) detail.last = messageRow(row);
      }
    }
    return details;
  },
  *unread(workspace, user, now, ids) {
    if (ids && !ids.length) return [];
    const selection = ids ? ` AND cm.conversation_id IN (${list(ids)})` : "";
    const nowArgs = now !== undefined ? [now] : [];
    const rows = yield q(`SELECT cm.conversation_id,
        ${unreadColumns(now === undefined ? undefined : "?")}
      ${unreadTables}
      WHERE cm.workspace_id = ? AND cm.user_id = ? AND cm.state = 'active'${selection} ORDER BY cm.conversation_id`, ...nowArgs, ...nowArgs, ...nowArgs, ...nowArgs, ...nowArgs, workspace, user, ...(ids ?? []));
    return rows.map((row) => ({ conversation: String(row.conversation_id), unread: Number(row.unread), mentions: Number(row.mentions), threadUnread: Number(row.thread_unread) }));
  },
  *unreadMessages(workspace, user, conversation, from, limit, now) {
    return (yield q(`SELECT m.* FROM chat_messages m WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.position >= ?
      AND (m.app IS NOT NULL OR m.sender <> ?) AND ${notRemovedNorNotice}${now !== undefined ? " AND (m.expires_at IS NULL OR m.expires_at > ?)" : ""} AND m.position > ${readOf("?")}
      AND (m.thread_id = '' OR EXISTS (SELECT 1 FROM chat_follows f WHERE f.workspace_id = m.workspace_id
        AND f.conversation_id = m.conversation_id AND f.thread_id = m.thread_id AND f.user_id = ? AND f.following = 1))
      ORDER BY m.position LIMIT ?`, workspace, conversation, from, user, ...(now !== undefined ? [now] : []), user, user, limit)).map(messageRow);
  },
  *threadUnread(workspace, user, conversation, roots, from, now) {
    if (!roots.length) return [];
    const rows = yield q(`SELECT m.thread_id, COUNT(*) AS unread, SUM(CASE WHEN ${mentionsUser("?")} THEN 1 ELSE 0 END) AS mentions
      FROM chat_messages m
      LEFT JOIN chat_reads r ON r.workspace_id = m.workspace_id AND r.conversation_id = m.conversation_id AND r.user_id = ? AND r.thread_id = m.thread_id
      WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.thread_id IN (${list(roots)}) AND m.position >= ?
        AND (COALESCE(r.marked_unread, 0) = 1 OR m.app IS NOT NULL OR m.sender <> ?) AND ${notRemovedNorNotice}${now !== undefined ? " AND (m.expires_at IS NULL OR m.expires_at > ?)" : ""}
        AND m.position > COALESCE(r.position, 0) GROUP BY m.thread_id`, user, user, user, workspace, conversation, ...roots, from, user, ...(now !== undefined ? [now] : []));
    return roots.map((root) => {
      const row = rows.find((entry) => entry.thread_id === root);
      return { root, unread: Number(row?.unread ?? 0), mentions: Number(row?.mentions ?? 0) };
    });
  },
  *reads(workspace, user, conversation) {
    return (yield q("SELECT * FROM chat_reads WHERE workspace_id = ? AND user_id = ? AND conversation_id = ? ORDER BY thread_id", workspace, user, conversation)).map(readRow);
  },
  *receiptPreference(workspace, user) {
    const [row] = yield q("SELECT enabled, revision FROM chat_receipt_preferences WHERE workspace_id = ? AND user_id = ?", workspace, user);
    return row ? { enabled: Number(row.enabled) === 1, revision: Number(row.revision) } : { enabled: true, revision: 0 };
  },
  *setReceiptPreference(workspace, user, enabled) {
    yield q(`INSERT INTO chat_receipt_preferences (workspace_id, user_id, enabled, revision) VALUES (?, ?, ?, ?)
      ON CONFLICT (workspace_id, user_id) DO UPDATE SET enabled = excluded.enabled, revision = chat_receipt_preferences.revision + 1
      WHERE chat_receipt_preferences.enabled <> excluded.enabled`, workspace, user, enabled ? 1 : 0, enabled ? 0 : 1);
  },
  *sharedReads(workspace, conversation, thread, policy, from, through, after, limit) {
    const rows = yield q(`SELECT r.user_id, r.receipt_from, r.receipt_through, ${memberFloor} AS floor
      FROM chat_reads r JOIN chat_members cm ON cm.workspace_id = r.workspace_id AND cm.conversation_id = r.conversation_id
        AND cm.user_id = r.user_id AND cm.state = 'active' AND cm.added_at = r.receipt_joined
      LEFT JOIN chat_receipt_preferences p ON p.workspace_id = r.workspace_id AND p.user_id = r.user_id
      WHERE r.workspace_id = ? AND r.conversation_id = ? AND r.thread_id = ? AND r.receipt_policy = ? AND r.user_id > ?
        AND r.receipt_through >= ? AND r.receipt_from <= ? AND ${memberFloor} <= ?
        AND (r.receipt_revision = -1 OR (COALESCE(p.enabled, 1) = 1 AND COALESCE(p.revision, 0) = r.receipt_revision))
      ORDER BY r.user_id LIMIT ?`, workspace, conversation, thread, policy, after, from, through, through, limit);
    return rows.map(row => ({ user: String(row.user_id), from: Math.max(Number(row.floor), Number(row.receipt_from)), through: Number(row.receipt_through) }));
  },
  *putRead(entry, share) {
    const rows = yield writeRead(entry, share);
    return rows.length > 0;
  },
  *acknowledgeRead(entry, share) {
    const rows = yield writeRead(entry, share);
    if (!rows.length) return false;
    yield clearNotifications(entry.workspace, entry.user, entry.conversation, entry.thread, entry.position, entry.at);
    return true;
  },
  *setRead(entry) {
    const marked = entry.markedUnread ? 1 : 0;
    const rows = yield q(`INSERT INTO chat_reads (workspace_id, conversation_id, user_id, thread_id, position, at, marked_unread) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, user_id, thread_id) DO UPDATE SET position = excluded.position, at = excluded.at, marked_unread = excluded.marked_unread
      WHERE chat_reads.position <> excluded.position OR chat_reads.marked_unread <> excluded.marked_unread RETURNING position`,
    entry.workspace, entry.conversation, entry.user, entry.thread, entry.position, entry.at, marked);
    return rows.length > 0;
  },
  *starMessage(entry) {
    const rows = yield q(`INSERT INTO chat_starred_messages (workspace_id, person_id, message_id, conversation_id, starred_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, person_id, message_id) DO NOTHING RETURNING message_id`,
    entry.workspace, entry.personId, entry.messageId, entry.conversationId, entry.starredAt);
    return rows.length > 0;
  },
  *unstarMessage(workspace, personId, messageId) {
    const rows = yield q(`DELETE FROM chat_starred_messages WHERE workspace_id = ? AND person_id = ? AND message_id = ? RETURNING message_id`,
    workspace, personId, messageId);
    return rows.length > 0;
  },
  messageDetails,
  *starredMessageIds(workspace, personId, messageIds) {
    if (!messageIds.length) return [];
    const rows = yield q(`SELECT message_id FROM chat_starred_messages WHERE workspace_id = ? AND person_id = ? AND message_id IN (${list([...messageIds])})`,
    workspace, personId, ...messageIds);
    return rows.map((row) => String(row.message_id));
  },
  *starredMessages(workspace, personId, { beforeAt, beforeId, limit }) {
    const cursor = beforeAt !== undefined
      ? beforeId !== undefined ? "AND (starred_at < ? OR (starred_at = ? AND message_id < ?))" : "AND starred_at < ?"
      : "";
    const cursorParams = beforeAt !== undefined
      ? beforeId !== undefined ? [beforeAt, beforeAt, beforeId] : [beforeAt]
      : [];
    return (yield q(`SELECT * FROM chat_starred_messages WHERE workspace_id = ? AND person_id = ? ${cursor}
      ORDER BY starred_at DESC, message_id DESC LIMIT ?`, workspace, personId, ...cursorParams, limit)).map(starredMessageRow);
  },
  *follows(workspace, user, conversation) {
    return (yield q("SELECT * FROM chat_follows WHERE workspace_id = ? AND user_id = ? AND conversation_id = ? ORDER BY thread_id", workspace, user, conversation)).map(followRow);
  },
  *followers(workspace, conversation, thread) {
    return (yield q("SELECT * FROM chat_follows WHERE workspace_id = ? AND conversation_id = ? AND thread_id = ? ORDER BY user_id", workspace, conversation, thread)).map(followRow);
  },
  *putFollow(entry) {
    yield q(`INSERT INTO chat_follows (workspace_id, conversation_id, thread_id, user_id, following, at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, conversation_id, thread_id, user_id) DO UPDATE SET following = excluded.following, at = excluded.at`,
    entry.workspace, entry.conversation, entry.thread, entry.user, entry.following, entry.at);
  },
  *followed(workspace, user, limit) {
    return (yield q(`SELECT f.* FROM chat_follows f JOIN chat_members cm ON cm.workspace_id = f.workspace_id AND cm.conversation_id = f.conversation_id AND cm.user_id = f.user_id
      WHERE f.workspace_id = ? AND f.user_id = ? AND f.following = 1 AND cm.state = 'active'
      ORDER BY COALESCE((SELECT MAX(m.position) FROM chat_messages m WHERE m.workspace_id = f.workspace_id AND m.conversation_id = f.conversation_id AND m.thread_id = f.thread_id), 0) DESC,
        f.conversation_id, f.thread_id LIMIT ?`, workspace, user, limit)).map(followRow);
  },
  *awaitingReply(workspace, user, conversation, limit, now) {
    const root = "COALESCE(NULLIF(m.thread_id, ''), m.id)";
    // Rank messages still awaiting this member, then return a single readable root per thread (one pending main DM).
    const rows = yield q(`WITH pending AS (
      SELECT m.conversation_id, m.id AS source, ${root} AS root, m.position,
        ROW_NUMBER() OVER (PARTITION BY m.conversation_id, CASE WHEN c.kind='direct' AND m.thread_id='' THEN '' ELSE ${root} END ORDER BY m.position DESC) AS rank
      FROM chat_members cm
      JOIN chat_conversations c ON c.workspace_id=cm.workspace_id AND c.id=cm.conversation_id
      JOIN chat_messages m ON m.workspace_id=cm.workspace_id AND m.conversation_id=cm.conversation_id
      JOIN chat_messages r ON r.workspace_id=m.workspace_id AND r.id=${root}
      WHERE cm.workspace_id=? AND cm.user_id=? AND cm.state='active' AND cm.muted=0 AND cm.notify<>'none'
        AND c.deleted_at IS NULL AND COALESCE(c.encrypted,0)=0 AND m.position>=(${memberFloor}) AND r.position>=(${memberFloor})
        AND r.removed_at IS NULL AND m.sender<>cm.user_id AND m.app IS NULL AND m.notice IS NULL AND m.removed_at IS NULL
        ${now !== undefined ? "AND (m.expires_at IS NULL OR m.expires_at > ?) AND (r.expires_at IS NULL OR r.expires_at > ?)" : ""}
        ${conversation ? "AND m.conversation_id=?" : ""}
        AND (c.kind='direct' OR (EXISTS (SELECT 1 FROM chat_mentions x WHERE x.workspace_id=m.workspace_id AND x.message_id=m.id AND x.user_id=cm.user_id) AND ${markShown("cm.user_id")})
          OR EXISTS (SELECT 1 FROM chat_follows f WHERE f.workspace_id=m.workspace_id AND f.conversation_id=m.conversation_id AND f.user_id=cm.user_id AND f.thread_id=m.thread_id AND f.following=1))
        AND NOT EXISTS (SELECT 1 FROM chat_messages a WHERE a.workspace_id=m.workspace_id AND a.conversation_id=m.conversation_id
          AND a.sender=cm.user_id AND a.app IS NULL AND a.notice IS NULL AND a.removed_at IS NULL AND a.position>m.position
          AND (a.thread_id=${root} OR (c.kind='direct' AND m.thread_id='' AND a.thread_id='')))
    ) SELECT conversation_id, source, root FROM pending WHERE rank=1 ORDER BY position DESC LIMIT ?`,
      workspace, user, ...(now !== undefined ? [now, now] : []), ...(conversation ? [conversation] : []), limit);
    return rows.map(row => ({ conversation: String(row.conversation_id), source: String(row.source), root: String(row.root) }));
  },
  *mentioning(workspace, user, { before, limit, now }) {
    return (yield q(`SELECT m.* FROM chat_messages m JOIN chat_members cm ON cm.workspace_id = m.workspace_id AND cm.conversation_id = m.conversation_id AND cm.user_id = ?
      WHERE m.workspace_id = ? AND cm.state = 'active' AND m.position >= (${memberFloor}) AND (m.app IS NOT NULL OR m.sender <> ?) AND m.removed_at IS NULL${now !== undefined ? " AND (m.expires_at IS NULL OR m.expires_at > ?)" : ""} AND ${mentionsUser("?")}
        ${before !== undefined ? "AND m.position < ?" : ""} ORDER BY m.position DESC LIMIT ?`,
    user, workspace, user, ...(now !== undefined ? [now] : []), user, user, ...(before !== undefined ? [before] : []), limit)).map(messageRow);
  },
  *withFiles(workspace, conversation, { before, from, limit, now }) {
    return (yield q(`SELECT * FROM chat_messages m WHERE m.workspace_id = ? AND m.conversation_id = ? AND m.position >= ? AND m.removed_at IS NULL${now !== undefined ? " AND (m.expires_at IS NULL OR m.expires_at > ?)" : ""}
        AND EXISTS (SELECT 1 FROM chat_files x WHERE x.workspace_id = m.workspace_id AND x.message_id = m.id) ${before !== undefined ? "AND m.position < ?" : ""}
      ORDER BY m.position DESC LIMIT ?`, workspace, conversation, from, ...(now !== undefined ? [now] : []), ...(before !== undefined ? [before] : []), limit)).map(messageRow);
  },
  *emojis(workspace, viewer, admin) {
    const rows = yield q(`SELECT * FROM chat_emojis WHERE workspace_id = ? AND
      (status = 'approved' OR (status = 'pending' AND (creator = ? OR ? = 1))) ORDER BY status DESC, name`, workspace, viewer, admin ? 1 : 0);
    return rows.map(emojiRow);
  },
  *emoji(workspace, name) {
    const [row] = yield q("SELECT * FROM chat_emojis WHERE workspace_id = ? AND name = ? AND status <> 'removed'", workspace, name);
    return row && emojiRow(row);
  },
  *addEmoji(workspace, emoji) {
    const rows = yield q(`INSERT INTO chat_emojis (workspace_id, id, name, creator, status, blob_key)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`, workspace, emoji.id, emoji.name, emoji.creator, emoji.status, emoji.blob);
    return rows.length > 0;
  },
  *reviewEmoji(workspace, id, action) {
    // Keep published names reserved so an old message can never acquire a different image.
    const sql = action === "reject" ? "DELETE FROM chat_emojis" :
      action === "approve" ? "UPDATE chat_emojis SET status = 'approved'" : "UPDATE chat_emojis SET status = 'removed'";
    const [row] = yield q(`${sql} WHERE workspace_id = ? AND id = ? AND status = ? RETURNING *`,
      workspace, id, action === "remove" ? "approved" : "pending");
    return row && emojiRow(row);
  },
  *reactions(workspace, messages) {
    if (!messages.length) return [];
    return (yield q(`SELECT * FROM chat_reactions WHERE workspace_id = ? AND message_id IN (${list(messages)}) ORDER BY at, event_id`, workspace, ...messages)).map(reactionRow);
  },
  *reactionByEvent(workspace, eventId) {
    const [row] = yield q("SELECT * FROM chat_reactions WHERE workspace_id = ? AND event_id = ?", workspace, eventId);
    return row && reactionRow(row);
  },
  *putReaction(entry) {
    yield q("DELETE FROM chat_reactions WHERE workspace_id = ? AND message_id = ? AND user_id = ? AND emoji = ?", entry.workspace, entry.message, entry.user, entry.emoji);
    yield q(`INSERT INTO chat_reactions (workspace_id, event_id, conversation_id, message_id, user_id, emoji, at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, event_id) DO UPDATE SET at = excluded.at`,
    entry.workspace, entry.eventId, entry.conversation, entry.message, entry.user, entry.emoji, entry.at);
  },
  *removeReaction(workspace, eventId) {
    yield q("DELETE FROM chat_reactions WHERE workspace_id = ? AND event_id = ?", workspace, eventId);
  },
  *holdMentionMarks(workspace, conversation, message, users, at) {
    for (const user of users) {
      yield q("INSERT INTO chat_mention_holds (workspace_id, message_id, user_id, conversation_id, held_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, message_id, user_id) DO NOTHING",
        workspace, message, user, conversation, at);
    }
  },
  *liftMentionMark(workspace, message, user) {
    return (yield q("DELETE FROM chat_mention_holds WHERE workspace_id = ? AND message_id = ? AND user_id = ? RETURNING user_id", workspace, message, user)).length > 0;
  },
  *mentionMarkHeld(workspace, message, user) {
    return (yield q("SELECT 1 AS held FROM chat_mention_holds WHERE workspace_id = ? AND message_id = ? AND user_id = ?", workspace, message, user)).length > 0;
  },
  *addNotifications(workspace, entries) {
    const added: StoredNotification[] = [];
    // Nine parameters per row. Keep well below even SQLite's older 999-variable limit.
    for (let i = 0; i < entries.length; i += 100) {
      const batch = entries.slice(i, i + 100);
      const rows = yield insertNotifications(workspace, batch);
      const ids = new Set(rows.map(row => String(row.id)));
      added.push(...batch.filter(entry => ids.has(entry.id)));
    }
    return added;
  },
  *putNotification(entry) {
    yield q(`INSERT INTO chat_notifications (workspace_id, id, user_id, conversation_id, thread_id, message_id, position, reason, at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET read_at = excluded.read_at`,
    entry.workspace, entry.id, entry.user, entry.conversation, entry.thread, entry.message, entry.position, entry.reason, entry.at, entry.readAt);
  },
  *notification(workspace, id) {
    const [row] = yield q("SELECT * FROM chat_notifications WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && notificationRow(row);
  },
  *notifications(workspace, user, { before, limit }) {
    return (yield q(`SELECT * FROM chat_notifications WHERE workspace_id = ? AND user_id = ? ${before !== undefined ? "AND at < ?" : ""} ORDER BY at DESC, id DESC LIMIT ?`,
      workspace, user, ...(before !== undefined ? [before] : []), limit)).map(notificationRow);
  },
  *readNotifications(workspace, user, conversation, thread, upTo, at) {
    yield clearNotifications(workspace, user, conversation, thread, upTo, at);
  },
  *pausedUntil(workspace, user) {
    const [row] = yield q("SELECT until FROM chat_pauses WHERE workspace_id = ? AND user_id = ?", workspace, user);
    return number(row?.until);
  },
  *putPause(workspace, user, until) {
    if (until === undefined) yield q("DELETE FROM chat_pauses WHERE workspace_id = ? AND user_id = ?", workspace, user);
    else yield q("INSERT INTO chat_pauses (workspace_id, user_id, until) VALUES (?, ?, ?) ON CONFLICT (workspace_id, user_id) DO UPDATE SET until = excluded.until", workspace, user, until);
  },
  *stream(workspace) {
    const [row] = yield q("SELECT since FROM chat_streams WHERE workspace_id = ?", workspace);
    return text(row?.since);
  },
  *putStream(workspace, since, at) {
    yield q("INSERT INTO chat_streams (workspace_id, since, at) VALUES (?, ?, ?) ON CONFLICT (workspace_id) DO UPDATE SET since = excluded.since, at = excluded.at", workspace, since, at);
  },

  *bindForward(workspace, user, operation, digest) {
    yield q("INSERT INTO chat_forward_operations (workspace_id, user_id, operation, fingerprint) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", workspace, user, operation, digest);
    const [row] = yield q("SELECT fingerprint FROM chat_forward_operations WHERE workspace_id = ? AND user_id = ? AND operation = ?", workspace, user, operation);
    return String(row!.fingerprint);
  },
  *forwardDeliveries(workspace, user, operation) {
    const rows = yield q("SELECT address, message_id, task_id, origin_json FROM chat_forward_deliveries WHERE workspace_id = ? AND user_id = ? AND operation = ?", workspace, user, operation);
    return rows.map(row => ({ address: String(row.address), ...(typeof row.message_id === "string" && { message: row.message_id }), ...(typeof row.task_id === "string" && { task: row.task_id }), origin: JSON.parse(String(row.origin_json)) }));
  },
  *recordForward(workspace, user, operation, delivery) {
    yield q("INSERT INTO chat_forward_deliveries (workspace_id, user_id, operation, address, message_id, task_id, origin_json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      workspace, user, operation, delivery.address, delivery.message, delivery.task, JSON.stringify(delivery.origin));
  },
  *forwardOrigins(workspace, messages) {
    if (!messages.length) return [];
    const rows = yield q(`SELECT message_id, origin_json FROM chat_forward_deliveries WHERE workspace_id = ? AND message_id IN (${list(messages)})`, workspace, ...messages);
    return rows.map(row => ({ message: String(row.message_id), origin: JSON.parse(String(row.origin_json)) }));
  },

  *messagesAfter(workspace, position, limit, conversation) {
    return (conversation === undefined
      ? yield q("SELECT * FROM chat_messages WHERE workspace_id = ? AND position > ? ORDER BY position LIMIT ?", workspace, position, limit)
      : yield q("SELECT * FROM chat_messages WHERE workspace_id = ? AND conversation_id = ? AND position > ? ORDER BY position LIMIT ?", workspace, conversation, position, limit)
    ).map(messageRow);
  },
  *expired(workspace, kinds, before, limit, afterPosition = 0) {
    if (!kinds.length) return [];
    return (yield q(`SELECT m.* FROM chat_messages m JOIN chat_conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
      WHERE m.workspace_id = ? AND c.kind IN (${list(kinds)}) AND m.position > ? AND (m.sent_at < ? OR m.retaining = 1) ORDER BY m.position LIMIT ?`, workspace, ...kinds, afterPosition, before, limit)).map(messageRow);
  },
  *invitationsForUser(workspace, user, state) {
    return (state === undefined
      ? yield q("SELECT * FROM chat_invitations WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC, id ASC", workspace, user)
      : yield q("SELECT * FROM chat_invitations WHERE workspace_id = ? AND user_id = ? AND state = ? ORDER BY created_at DESC, id ASC", workspace, user, state)
    ).map(invitationRow);
  },
  *invitationsForConversation(workspace, conversation, state) {
    return (state === undefined
      ? yield q("SELECT * FROM chat_invitations WHERE workspace_id = ? AND conversation_id = ? ORDER BY created_at DESC, id ASC", workspace, conversation)
      : yield q("SELECT * FROM chat_invitations WHERE workspace_id = ? AND conversation_id = ? AND state = ? ORDER BY created_at DESC, id ASC", workspace, conversation, state)
    ).map(invitationRow);
  },
  *invitation(workspace, id) {
    const [row] = yield q("SELECT * FROM chat_invitations WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && invitationRow(row);
  },
  *putInvitation(entry) {
    yield q(`INSERT INTO chat_invitations (workspace_id, id, conversation_id, user_id, invited_by, role, history, state, created_at, responded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET role = excluded.role, history = excluded.history, state = excluded.state, responded_at = excluded.responded_at`,
    entry.workspace, entry.id, entry.conversation, entry.user, entry.invitedBy, entry.role, JSON.stringify(entry.history), entry.state, entry.createdAt, entry.respondedAt);
  },
  *stats(workspace) {
    const [conversations] = yield q("SELECT COUNT(*) AS n FROM chat_conversations WHERE workspace_id = ? AND deleted_at IS NULL", workspace);
    const [messages] = yield q("SELECT COUNT(*) AS n FROM chat_messages WHERE workspace_id = ? AND notice IS NULL AND removed_at IS NULL", workspace);
    return { conversations: Number(conversations.n), messages: Number(messages.n) };
  },
  *appendProviderMessage(entry) {
    const existing = yield* chatStatements.providerEventByTx(entry.workspace, entry.txKey);
    if (existing) return existing;
    const seq = yield* chatStatements.nextProviderSeq(entry.workspace);
    const row = { ...entry, type: "message" as const, seq };
    yield* chatStatements.putProviderEvent(row);
    return row;
  },
  *nextProviderSeq(workspace) {
    const [row] = yield q(`INSERT INTO chat_provider_counters (workspace_id, value) VALUES (?, 1)
      ON CONFLICT (workspace_id) DO UPDATE SET value = chat_provider_counters.value + 1 RETURNING value`, workspace);
    return Number(row.value);
  },
  *latestProviderSeq(workspace) {
    const [row] = yield q("SELECT value FROM chat_provider_counters WHERE workspace_id = ?", workspace);
    return row ? Number(row.value) : 0;
  },
  *providerSearchHeads() {
    return (yield q("SELECT workspace_id, value FROM chat_provider_counters ORDER BY workspace_id"))
      .map(row => ({ workspace: String(row.workspace_id), seq: Number(row.value) }));
  },
  *providerSearchChanges(workspace, after, limit) {
    // Do not transfer or parse the original message payload to build a derived index.
    return (yield q(`SELECT room_id, event_id, seq, search_text, event_type, target_event_id, redacted_at
      FROM chat_provider_events WHERE workspace_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
      workspace, after, limit)).map(row => ({
        room: String(row.room_id), eventId: String(row.event_id), seq: Number(row.seq),
        ...(row.search_text != null && row.redacted_at == null && { searchText: String(row.search_text) }),
        ...(row.event_type === "redaction" && row.target_event_id != null && { remove: String(row.target_event_id) }),
      }));
  },
  *providerEvent(workspace, eventId) {
    const [row] = yield q("SELECT * FROM chat_provider_events WHERE workspace_id = ? AND event_id = ?", workspace, eventId);
    return row && providerEventRow(row);
  },
  *providerEventByTx(workspace, txKey) {
    const [row] = yield q("SELECT * FROM chat_provider_events WHERE workspace_id = ? AND tx_key = ?", workspace, txKey);
    return row && providerEventRow(row);
  },
  *putProviderEvent(entry) {
    yield q(`INSERT INTO chat_provider_events
      (workspace_id, seq, room_id, event_id, tx_key, event_type, sender, target_event_id, at, payload, search_text, redacted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.workspace, entry.seq, entry.room, entry.eventId, entry.txKey, entry.type, entry.sender, entry.target, entry.at,
    JSON.stringify(entry.payload), entry.searchText, entry.redactedAt);
  },
  *redactProviderEvent(workspace, room, eventId, at) {
    yield q(`UPDATE chat_provider_events SET payload = '{}', search_text = NULL, redacted_at = ?
      WHERE workspace_id = ? AND room_id = ? AND event_id = ? AND redacted_at IS NULL`, at, workspace, room, eventId);
  },
  *providerPreviews(workspace, events) {
    const ids = [...events.keys()];
    const found: StoredProviderEvent[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      const rows = yield q(`SELECT * FROM chat_provider_events
        WHERE workspace_id = ? AND redacted_at IS NULL AND event_id IN (${list(batch)})`, workspace, ...batch);
      for (const row of rows) {
        if (events.get(String(row.event_id)) === row.room_id) found.push(providerEventRow(row));
      }
    }
    return found;
  },
  *providerEventsByIds(workspace, room, eventIds) {
    const rooms = typeof room === "string" ? [room] : room;
    if (!eventIds.length || !rooms.length) return [];
    return (yield q(`SELECT * FROM chat_provider_events
      WHERE workspace_id = ? AND room_id IN (${list(rooms)}) AND redacted_at IS NULL AND event_id IN (${list(eventIds)})`,
    workspace, ...rooms, ...eventIds)).map(providerEventRow);
  },
  *providerEdits(workspace, room, target) {
    return (yield q(`SELECT event_id FROM chat_provider_events
      WHERE workspace_id = ? AND room_id = ? AND target_event_id = ? AND event_type = 'edit' ORDER BY seq ASC`,
    workspace, room, target)).map((row) => String(row.event_id));
  },
  *providerEventsAfter(workspace, afterSeq, limit) {
    return (yield q(`SELECT * FROM chat_provider_events
      WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, workspace, afterSeq, limit)).map(providerEventRow);
  },
  *searchProviderEvents(workspace, rooms, tokens, beforeSeq, limit) {
    if (!rooms.length || !tokens.length) return [];
    const likePattern = (token: string) => `%${token.replace(/[\\%_]/g, "\\$&")}%`;
    const conditions = tokens.map(() => "search_text LIKE ? ESCAPE '\\'").join(" AND ");
    const rows = yield q(`SELECT room_id, event_id, seq FROM chat_provider_events
      WHERE workspace_id = ? AND room_id IN (${list(rooms)}) AND redacted_at IS NULL AND search_text IS NOT NULL
        AND ${conditions}${beforeSeq !== undefined ? " AND seq < ?" : ""}
      ORDER BY seq DESC LIMIT ?`,
    workspace, ...rooms, ...tokens.map(likePattern), ...(beforeSeq !== undefined ? [beforeSeq] : []), limit);
    return rows.map((row) => ({ room: String(row.room_id), eventId: String(row.event_id), seq: Number(row.seq) }));
  },
  *putProviderMedia(entry) {
    yield q(`INSERT INTO chat_provider_media (workspace_id, id, blob_key, media_type, size, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, id) DO UPDATE SET blob_key = excluded.blob_key, media_type = excluded.media_type, size = excluded.size`,
    entry.workspace, entry.id, entry.blobKey, entry.mediaType, entry.size, entry.createdAt);
  },
  *providerMedia(workspace, id) {
    const [row] = yield q("SELECT * FROM chat_provider_media WHERE workspace_id = ? AND id = ?", workspace, id);
    return row && providerMediaRow(row);
  },
  *setHidden(workspace, conversation, user, through, at) {
    yield q("UPDATE chat_members SET hidden_through = ?, changed_at = ? WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?",
      through, at, workspace, conversation, user);
  },
  *setBlockedPeer(workspace, conversation, user, peer, at) {
    yield q("UPDATE chat_members SET blocked_peer = ?, changed_at = ? WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?",
      peer, at, workspace, conversation, user);
  },
  *directBlocks(workspace, user) {
    const rows = yield q(`SELECT user_id, blocked_peer FROM chat_members WHERE workspace_id = ? AND blocked_peer IS NOT NULL
      AND (user_id = ? OR blocked_peer = ?)`, workspace, user, user);
    return rows.map(row => ({ user: String(row.user_id), peer: String(row.blocked_peer) }));
  },
  *setPin(workspace, conversation, user, pinnedAt, at) {
    yield q("UPDATE chat_members SET pinned_at = ?, changed_at = ? WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?",
      pinnedAt, at, workspace, conversation, user);
  },
  *clearHistory(workspace, conversation, user, position, at) {
    const [row] = yield q(`UPDATE chat_members
      SET cleared_before_position = CASE WHEN cleared_before_position >= ? THEN cleared_before_position ELSE ? END,
          changed_at = ?
      WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?
      RETURNING cleared_before_position`,
    position, position, at, workspace, conversation, user);
    return row ? Number(row.cleared_before_position) : 0;
  },
  *dueForExpiry(workspace, now, limit) {
    if (limit <= 0) return [];
    return (yield q(`SELECT * FROM chat_messages
      WHERE workspace_id = ? AND expires_at IS NOT NULL AND expires_at <= ? AND removed_at IS NULL
      ORDER BY expires_at ASC LIMIT ?`, workspace, now, limit)).map(messageRow);
  },
  *triggerEphemeralRead(workspace, conversation, messageIds, now, readSeconds) {
    const ids = [...new Set(messageIds)];
    if (!ids.length) return [];
    const readDeadline = now + readSeconds * 1000;
    const rows = yield q(`UPDATE chat_messages
      SET read_triggered_at = ?,
          expires_at = CASE
            WHEN unread_expires_at IS NOT NULL AND unread_expires_at < ?
              AND (expires_at IS NULL OR unread_expires_at <= expires_at)
              THEN unread_expires_at
            WHEN expires_at IS NOT NULL AND expires_at < ?
              THEN expires_at
            ELSE ?
          END
      WHERE workspace_id = ? AND conversation_id = ? AND id IN (${list(ids)})
        AND read_triggered_at IS NULL AND removed_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
      RETURNING id, expires_at, read_triggered_at`,
    now, readDeadline, readDeadline, readDeadline, workspace, conversation, ...ids, now);
    return rows
      .map((row) => ({ id: String(row.id), expiresAt: Number(row.expires_at), readTriggeredAt: Number(row.read_triggered_at) }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  },
  *updateEphemeralTimer(workspace, conversation, config, at) {
    yield q("UPDATE chat_conversations SET ephemeral_config = ?, changed_at = ?, version = version + 1 WHERE workspace_id = ? AND id = ?",
      JSON.stringify(config), at, workspace, conversation);
  },
  *endEphemeral(workspace, conversation, endedBy, endedAt) {
    yield q(`UPDATE chat_conversations
      SET ephemeral_ended_at = ?, ephemeral_ended_by = ?, changed_at = ?, version = version + 1
      WHERE workspace_id = ? AND id = ? AND ephemeral_ended_at IS NULL`,
    endedAt, endedBy, endedAt, workspace, conversation);
  },
  *searchByType(workspace, filter) {
    if (!filter.conversations.length || filter.limit <= 0) return [];
    const where = ["workspace_id = ?", "removed_at IS NULL", "notice IS NULL", "(expires_at IS NULL OR expires_at > ?)"];
    const values: unknown[] = [workspace, filter.now];
    const conversations = [...new Set(filter.conversations)];
    const nonZeroFloors = conversations.filter((id) => (filter.floors[id] ?? 0) > 0);
    if (conversations.length === 1) {
      where.push("conversation_id = ?");
      values.push(conversations[0]);
      if (nonZeroFloors.length) {
        where.push("position >= ?");
        values.push(filter.floors[conversations[0]]);
      }
    } else if (!nonZeroFloors.length) {
      where.push(`conversation_id IN (${list(conversations)})`);
      values.push(...conversations);
    } else {
      where.push(`(${conversations.map(() => "(conversation_id = ? AND position >= ?)").join(" OR ")})`);
      for (const id of conversations) values.push(id, filter.floors[id] ?? 0);
    }
    switch (filter.type) {
      case "image": where.push("has_image = 1"); break;
      case "video": where.push("has_video = 1"); break;
      case "link": where.push("has_link = 1"); break;
      case "file": where.push("has_file = 1"); break;
      case "text": where.push("has_image = 0 AND has_video = 0 AND has_file = 0 AND voice IS NULL"); break;
    }
    if (filter.sender !== undefined) { where.push("sender = ?"); values.push(filter.sender); }
    if (filter.after !== undefined) { where.push("sent_at >= ?"); values.push(filter.after); }
    if (filter.before !== undefined) { where.push("sent_at < ?"); values.push(filter.before); }
    if (filter.beforePosition !== undefined) { where.push("position < ?"); values.push(filter.beforePosition); }
    return (yield q(`SELECT * FROM chat_messages WHERE ${where.join(" AND ")} ORDER BY position DESC LIMIT ?`, ...values, filter.limit)).map(messageRow);
  },
  *unclassifiedMessages(workspace, limit) {
    if (limit <= 0) return [];
    return (yield q(`SELECT * FROM chat_messages
      WHERE workspace_id = ? AND classified_at IS NULL AND removed_at IS NULL AND notice IS NULL
      ORDER BY position DESC LIMIT ?`, workspace, limit)).map(messageRow);
  },
  *setMessageClassifications(workspace, updates) {
    for (const entry of updates) {
      yield q(`UPDATE chat_messages SET has_image = ?, has_video = ?, has_link = ?, has_file = ?, classified_at = ?
        WHERE workspace_id = ? AND id = ?`,
      entry.hasImage, entry.hasVideo, entry.hasLink, entry.hasFile, entry.classifiedAt, workspace, entry.id);
    }
  },
  *linkPreviewCache(workspace, urlHash) {
    const [row] = yield q("SELECT * FROM chat_link_previews WHERE workspace_id = ? AND url_hash = ?", workspace, urlHash);
    return row && linkPreviewCacheRow(row);
  },
  *putLinkPreviewCache(entry) {
    yield q(`INSERT INTO chat_link_previews (workspace_id, url_hash, url, title, description, site_name, favicon_url, image_key, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, url_hash) DO UPDATE SET url = excluded.url, title = excluded.title, description = excluded.description,
        site_name = excluded.site_name, favicon_url = excluded.favicon_url, image_key = excluded.image_key, fetched_at = excluded.fetched_at`,
    entry.workspace, entry.urlHash, entry.url, entry.title, entry.description ?? null, entry.siteName ?? null, entry.faviconUrl ?? null, entry.imageKey ?? null, entry.fetchedAt);
  },
  *deleteLinkPreviewCacheByImage(workspace, imageKey) {
    const escaped = imageKey.replace(/[\\%_]/g, "\\$&");
    yield q("DELETE FROM chat_link_previews WHERE workspace_id = ? AND (image_key = ? OR favicon_url LIKE ? ESCAPE '\\')",
      workspace, imageKey, `%/${escaped}`);
  },
  *linkPreviewImageReferences(workspace, imageKey) {
    const escaped = imageKey.replace(/[\\%_]/g, "\\$&");
    const rows = yield q(`SELECT preview_json FROM chat_messages
      WHERE workspace_id = ? AND removed_at IS NULL AND preview_json IS NOT NULL AND preview_json LIKE ? ESCAPE '\\'`,
    workspace, `%${escaped}%`);
    const suffix = `/${imageKey}`;
    let count = 0;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.preview_json)) as OutsideLinkPreview;
        if (parsed.imageKey === imageKey || parsed.faviconUrl?.endsWith(suffix)) count++;
      } catch {
        // Ignore malformed JSON rows.
      }
    }
    return count;
  },
  *sections(workspace, user) {
    const rows = yield q(
      "SELECT * FROM chat_sections WHERE workspace_id = ? AND user_id = ? ORDER BY position ASC, created_at ASC, id ASC",
      workspace, user,
    );
    return rows.map((row): StoredChatSection => ({
      workspace: String(row.workspace_id),
      id: String(row.id),
      user: String(row.user_id),
      name: String(row.name),
      position: Number(row.position),
      collapsed: Boolean(Number(row.collapsed)),
      createdAt: Number(row.created_at),
      changedAt: Number(row.changed_at),
    }));
  },
  *section(workspace, user, id) {
    const [row] = yield q(
      "SELECT * FROM chat_sections WHERE workspace_id = ? AND id = ? AND user_id = ?",
      workspace, id, user,
    );
    if (!row) return undefined;
    return {
      workspace: String(row.workspace_id),
      id: String(row.id),
      user: String(row.user_id),
      name: String(row.name),
      position: Number(row.position),
      collapsed: Boolean(Number(row.collapsed)),
      createdAt: Number(row.created_at),
      changedAt: Number(row.changed_at),
    };
  },
  *putSection(entry) {
    yield q(
      `INSERT INTO chat_sections (workspace_id, id, user_id, name, position, collapsed, created_at, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, position = excluded.position,
         collapsed = excluded.collapsed, changed_at = excluded.changed_at`,
      entry.workspace, entry.id, entry.user, entry.name, entry.position, flag(entry.collapsed), entry.createdAt, entry.changedAt,
    );
  },
  *deleteSection(workspace, user, id) {
    const [existing] = yield q("SELECT id FROM chat_sections WHERE workspace_id = ? AND id = ? AND user_id = ?", workspace, id, user);
    if (!existing) return false;
    yield q("DELETE FROM chat_section_items WHERE workspace_id = ? AND user_id = ? AND section_id = ?", workspace, user, id);
    yield q("DELETE FROM chat_sections WHERE workspace_id = ? AND id = ? AND user_id = ?", workspace, id, user);
    return true;
  },
  *reorderSections(workspace, user, orderedIds, changedAt) {
    for (let i = 0; i < orderedIds.length; i++) {
      yield q(
        "UPDATE chat_sections SET position = ?, changed_at = ? WHERE workspace_id = ? AND id = ? AND user_id = ?",
        i, changedAt, workspace, orderedIds[i], user,
      );
    }
  },
  *sectionItems(workspace, user) {
    const rows = yield q(
      "SELECT * FROM chat_section_items WHERE workspace_id = ? AND user_id = ? ORDER BY assigned_at ASC, conversation_id ASC",
      workspace, user,
    );
    return rows.map((row): StoredChatSectionItem => ({
      workspace: String(row.workspace_id),
      user: String(row.user_id),
      conversation: String(row.conversation_id),
      section: String(row.section_id),
      assignedAt: Number(row.assigned_at),
    }));
  },
  *setSectionItem(workspace, user, conversation, section, assignedAt) {
    if (section === null) {
      yield q("DELETE FROM chat_section_items WHERE workspace_id = ? AND user_id = ? AND conversation_id = ?", workspace, user, conversation);
      return;
    }
    yield q(
      `INSERT INTO chat_section_items (workspace_id, user_id, conversation_id, section_id, assigned_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, user_id, conversation_id) DO UPDATE SET section_id = excluded.section_id, assigned_at = excluded.assigned_at`,
      workspace, user, conversation, section, assignedAt,
    );
  },
};
