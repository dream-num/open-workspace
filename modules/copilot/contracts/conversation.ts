/** Live events shared by the private Chat and call controls. */
export { agentProfileChanged } from "@open-workspace/core/agent-activity";
export const conversationChanged = "copilot.agent.conversation.changed";
export const meetingPreviewSourceChanges = ["calendar.event.updated", "calendar.event.deleted", "chat.message.edited", "chat.message.removed"];
export const copilotRunStarted = "copilot.run.started";
export const copilotSessionRemoved = "copilot.session.removed";
/** Source changes that refresh the employee's private secretary conversation. */
export const secretarySourceChanges = ["mail.message.sent", "mail.message.arrived", "mail.message.moved", "files.file.changed", "chat.message.created", "chat.message.edited", "chat.message.removed", "chat.member.removed", "chat.preference.changed", "chat.conversation.deleted"];

/** A private conversation with the signed-in person's Workspace Agent. */
export const highlightSources = ["direct", "mention", "thread"] as const;
export const highlightFormats = ["todo", "doc", "sheet", "slide"] as const;
export type HighlightFormat = (typeof highlightFormats)[number];
export type HighlightSource = (typeof highlightSources)[number];
export interface HighlightPreferences { sources: HighlightSource[]; minutes: number; version: number }
export interface ChatHighlight { author: string; excerpt: string; route: string; reason: HighlightSource }

export interface AgentNotice {
  id: string;
  at: number;
  kind: "proposal" | "work";
  title: string;
  highlight?: ChatHighlight[];
  highlightRevision?: string;
  highlightOutputs?: { id: string; format: HighlightFormat }[];
  minutes?: { recording: string; points: string[]; todos?: { id: string; title: string }[] };
  meetingRecap?: {
    summary: string;
    call: string;
    meeting?: string;
    title?: string;
    decisions: string[];
    actions: { title: string; todo?: string; dueDate?: string; acceptedInMeeting?: boolean }[];
    openQuestions?: string[];
    link: string;
    file?: string;
  };
  preparation?: { event: string; recurrenceId: string; start: string; points: { text: string; route: string }[]; file?: string };
  todo?: { id: string; title: string };
  report?: { id: string; name: string };
  followup?: { mailbox: string; message: string; item: string; subject: string; excerpt: string; recipients: string[]; reply?: string };
  attendeeNotes?: { id: string; call: string; meeting?: string; meetingTitle?: string; agentName: string; summary: string; spokeUpdate: boolean; itemCount: number };
  request?: string;
}

export interface AgentCallingSettings {
  enabled: boolean;
  onProposal: boolean;
  at?: number;
  /** The event to discuss at the chosen time, checked again as the person when read. */
  calendarEvent?: string;
  version: number;
}

export const agentCallStates = ["ringing", "accepted", "declined", "ended", "missed"] as const;
export interface AgentCallInvitation {
  id: string;
  session: string;
  state: (typeof agentCallStates)[number];
  createdAt: number;
  expiresAt: number;
}

export interface AgentConversation {
  session: string;
  /** Changes when the employee clears the conversation. */
  generation?: number;
  notices: AgentNotice[];
  highlightPreferences?: HighlightPreferences;
  calling: AgentCallingSettings;
  invitation?: AgentCallInvitation;
}
