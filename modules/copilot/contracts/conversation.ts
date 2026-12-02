/** Live events shared by the private Chat and call controls. */
export { agentProfileChanged } from "@open-workspace/core/agent-activity";
export const conversationChanged = "copilot.agent.conversation.changed";
export const meetingPreviewSourceChanges = ["calendar.event.updated", "calendar.event.deleted", "chat.message.edited", "chat.message.removed"];
export const copilotRunStarted = "copilot.run.started";
export const copilotSessionRemoved = "copilot.session.removed";
/** The mail thread or generated report shown in an employee's private secretary conversation has changed. */
export const secretarySourceChanges = ["mail.message.sent", "mail.message.arrived", "mail.message.moved", "files.file.changed"];

/** A private conversation with the signed-in person's Workspace Agent. */
export interface AgentNotice {
  id: string;
  at: number;
  kind: "proposal" | "work";
  title: string;
  minutes?: { recording: string; points: string[] };
  preparation?: { event: string; recurrenceId: string; start: string; points: { text: string; route: string }[]; file?: string };
  todo?: { id: string; title: string };
  report?: { id: string; name: string };
  followup?: { mailbox: string; message: string; item: string; subject: string; excerpt: string; recipients: string[]; reply?: string };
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
  calling: AgentCallingSettings;
  invitation?: AgentCallInvitation;
}
