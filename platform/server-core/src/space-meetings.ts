import type { ExecutionContext } from "@open-workspace/core/context";
import type { TimeZoneId } from "@open-workspace/core/localization";
import type { PersonAvailability, SpaceMeetingSlot } from "@open-workspace/core/space-meeting";
import { token } from "./module.ts";

/*
 * Planning a meeting arranged from a Chat space (CA6; requirements-agent-host, AGH-250, AGH-251).
 *
 * Copilot provides this port so Chat does not import Copilot and Copilot does not import Chat or Calendar.
 * - `proposeSlots`: chooses up to three candidate times from members' free/busy intervals and working hours only —
 *   never event titles or details (AGP-025).
 * - `draftAgenda`: drafts a concise meeting title and agenda from audience-checked thread messages (AGH-010, AGH-251).
 */

export interface SpaceMeetingPlanner {
  proposeSlots(
    context: ExecutionContext,
    input: {
      from: number;
      to: number;
      durationMinutes: number;
      people: readonly PersonAvailability[];
      maxSlots?: number;
      referenceZone?: TimeZoneId;
    },
  ): Promise<SpaceMeetingSlot[]>;
  draftAgenda(
    context: ExecutionContext,
    input: {
      title?: string;
      messages: readonly { author: string; text: string }[];
      language?: string;
    },
  ): Promise<{ title: string; agenda: string }>;
}

/** Looked up when used: Copilot starts after Chat. */
export const SPACE_MEETING_PLANNER = token<SpaceMeetingPlanner>(
  "workspace.space-meeting-planner",
  "finding common meeting times and drafting agendas for a Chat space",
  "on-use",
);
