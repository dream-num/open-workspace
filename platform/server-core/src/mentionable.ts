import { token } from "./module.ts";

/** A connector as a place may show it to a person, with the description approved for the picker. */
export interface MentionableConnector {
  id: string;
  name: string;
  kind: "agent" | "mcp";
  description: string;
}

export type MentionPlace = "chat";

export interface Mentionable {
  list(workspace: string, person: string, place: MentionPlace): Promise<MentionableConnector[]>;
  /** Absent when the connector is unknown or no longer admitted for the person and place. */
  get(workspace: string, person: string, place: MentionPlace, id: string): Promise<MentionableConnector | undefined>;
}

export const MENTIONABLE = token<Mentionable>("workspace.mentionable", "the connectors admitted for a person and place");
