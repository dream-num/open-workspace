import type { CrmContextResult, OutsideConnectionCitation } from "@open-workspace/core/outside-connections";

/*
 * Mail AI contracts (BP24; MAI-001 to MAI-005).
 *
 * Pure types and constants shared between `mail-server` and `mail-client`.
 * - `MAIL_ASSISTANT_USE` is governed by the `mail.assistant` AI feature (`sends: ["messages", "typed"]`).
 * - `MAIL_WRITING_USE` (`mail.compose`) continues to govern `mail.writing` (`sends: ["typed"]`), now also powering
 *   compose tone/length refinements (`mail.ai.draft`).
 * - CRM context (`mail.ai.crm.context`) queries the unified X6/X8 `OUTSIDE_CONNECTIONS_PORT` without requiring a model.
 */

/** Model use for thread-aware Mail AI assistance (replies, summaries, Q&A, meeting time extraction). */
export const MAIL_ASSISTANT_USE = "mail.assistant";

export const mailAiDraftActions = ["draft", "formalize", "elaborate", "shorten", "polish"] as const;
export type MailAiDraftAction = (typeof mailAiDraftActions)[number];

export const mailAiTones = ["professional", "friendly", "concise", "direct"] as const;
export type MailAiTone = (typeof mailAiTones)[number];

export const mailAiReplyModes = ["suggest", "draft", "formalize", "elaborate", "shorten", "polish"] as const;
export type MailAiReplyMode = (typeof mailAiReplyModes)[number];

export const MAIL_AI_QUESTION_LIMIT = 2000;
export const MAIL_AI_INSTRUCTIONS_LIMIT = 4000;
export const MAIL_AI_BODY_LIMIT = 12_000;

export interface MailAiDraftResult {
  text: string;
  subject?: string;
  action: MailAiDraftAction;
  tone?: MailAiTone;
  crmUsed: boolean;
  notices: string[];
}

export interface MailAiReplySuggestion {
  label: string;
  tone: MailAiTone;
  text: string;
}

export interface MailAiReplyResult {
  mailbox: string;
  message: string;
  subject: string;
  to: string[];
  text: string;
  suggestions: MailAiReplySuggestion[];
  draftId?: string;
  crmUsed: boolean;
  notices: string[];
}

export interface MailAiSummaryActionItem {
  text: string;
  owner?: string;
  due?: string;
}

export interface MailAiSummaryResult {
  mailbox: string;
  threadId: string;
  subject: string;
  messageCount: number;
  summary: string;
  bullets: string[];
  actionItems: MailAiSummaryActionItem[];
  keyParticipants: string[];
  notices: string[];
}

export interface MailAiCitation {
  mailbox: string;
  message: string;
  subject: string;
  from: string;
  receivedAt: number;
  excerpt: string;
}

export interface MailAiCrmContextResult {
  configured: boolean;
  connectorCount: number;
  reason?: string;
  queried: {
    emails: string[];
    domains: string[];
  };
  results: CrmContextResult[];
  citations?: OutsideConnectionCitation[];
}

export interface MailAiAskResult {
  mailbox: string;
  scope: "thread" | "mailbox";
  answer: string;
  citations: MailAiCitation[];
  crmContext?: MailAiCrmContextResult;
  notices: string[];
}

export interface MailAiTimeSlot {
  start: string;
  end: string;
  localStart: string;
  localEnd: string;
  timeZone: string;
  label: string;
  attendeesAvailable: string[];
}

export interface MailAiSuggestTimesResult {
  mailbox: string;
  message: string;
  meetingTitle: string;
  durationMinutes: number;
  timeZone: string;
  calendarChecked: boolean;
  reason?: string;
  slots: MailAiTimeSlot[];
  replySnippet: string;
  notices: string[];
}
