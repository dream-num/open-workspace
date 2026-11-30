/** Live events shared by the private Chat and call controls. */
export const agentProfileChanged = "copilot.agent.changed";
export const conversationChanged = "copilot.agent.conversation.changed";
export const copilotRunStarted = "copilot.run.started";
export const copilotSessionRemoved = "copilot.session.removed";

/** A private conversation with the signed-in person's Workspace Agent. */
export interface AgentNotice {
  id: string;
  at: number;
  kind: "proposal" | "work";
  title: string;
  minutes?: { recording: string; points: string[] };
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
