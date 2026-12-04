/** The organizer's attendance report is scoped to one actual call of a meeting. Times are UTC milliseconds. */
export interface AttendanceRow {
  user: string;
  name: string;
  firstJoinedAt: number;
  lastLeftAt: number;
  durationMs: number;
}

export interface AttendanceReport {
  meeting: string;
  call: string;
  enabled: boolean;
  version: number;
  /** Rows are released after a tracked call ends with at least two distinct people observed. */
  state: "untracked" | "in_progress" | "insufficient" | "ready";
  attendees: AttendanceRow[];
  /** The agents that took part as participants of their own, apart from the people (AGH-100). Absent when none did. */
  agents?: AttendanceRow[];
}

export interface AttendanceSelection { meeting: string; call: string }
export interface AttendanceChange extends AttendanceSelection { enabled: boolean; expectedVersion: number }

const text = { type: "string", minLength: 1 } as const;
const number = { type: "integer", minimum: 0 } as const;
const boolean = { type: "boolean" } as const;
const selection = { meeting: text, call: text };
const row = { user: text, name: { type: "string" }, firstJoinedAt: number, lastLeftAt: number, durationMs: number };
export const attendanceSelection = { type: "object", additionalProperties: false, required: ["meeting", "call"], properties: selection } as const;
export const attendanceChange = {
  type: "object", additionalProperties: false, required: ["meeting", "call", "enabled", "expectedVersion"],
  properties: { ...selection, enabled: boolean, expectedVersion: number },
} as const;
export const attendanceReport = {
  type: "object", additionalProperties: false, required: ["meeting", "call", "enabled", "version", "state", "attendees"],
  properties: {
    ...selection, enabled: boolean, version: number, state: { enum: ["untracked", "in_progress", "insufficient", "ready"] },
    attendees: { type: "array", items: { type: "object", additionalProperties: false, required: Object.keys(row), properties: row } },
    agents: { type: "array", description: "The agents that took part as participants of their own, listed apart from the people.", items: { type: "object", additionalProperties: false, required: Object.keys(row), properties: row } },
  },
} as const;
