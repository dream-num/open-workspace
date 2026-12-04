import { randomUUID } from "node:crypto";
import type { AttendanceChange, AttendanceReport, AttendanceRow, AttendanceSelection } from "@open-workspace/core/call-attendance";
import { callOver } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { appointmentMark } from "@open-workspace/server-core/agent-delegations";
import type { CallAttendance } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import type { AttendanceInterval, CallRecord, EndpointRecord, RtcRepository } from "./repository.ts";

/** Keep the seat and its observed presence in the same RTC transaction. A waiting-room request has no seat. */
export async function putTimedEndpoint(store: RtcRepository, call: CallRecord, endpoint: EndpointRecord) {
  await store.putEndpoint(endpoint);
  if (call.mode !== "meeting") return;
  if (endpoint.state === "connected") await store.openAttendance(endpoint, randomUUID(), endpoint.seenAt);
  else await store.closeAttendance(call.workspace, call.id, endpoint.leftAt ?? endpoint.seenAt, endpoint.id);
}

function summarize(intervals: AttendanceInterval[]): AttendanceRow[] {
  // The repository orders by person then start. An interval entirely covered by another device adds no duration.
  const people: AttendanceRow[] = [];
  for (const interval of intervals) {
    const previous = people.at(-1);
    if (!previous || previous.user !== interval.user) {
      people.push({ user: interval.user, name: interval.name, firstJoinedAt: interval.started, lastLeftAt: interval.ended, durationMs: interval.ended - interval.started });
    } else {
      previous.durationMs += Math.max(0, interval.ended - Math.max(previous.lastLeftAt, interval.started));
      previous.lastLeftAt = Math.max(previous.lastLeftAt, interval.ended);
    }
  }
  return people;
}

export function createAttendance(repository: RtcRepository, events: Pick<Events, "publish">, now = Date.now): CallAttendance {
  const report = (ctx: ExecutionContext, input: AttendanceSelection, change?: AttendanceChange): Promise<AttendanceReport> =>
    repository.atomically(async store => {
      const c = await store.call(ctx.workspace, input.call);
      if (!c || c.mode !== "meeting" || c.originType !== "meet.meeting" || c.originId !== input.meeting) {
        throw new WorkspaceError("not_found", "This meeting has no such call.");
      }
      let setting = await store.attendanceSetting(ctx.workspace, c.id) ?? { version: 0, enabled: false };
      if (change) {
        const replay = setting.version === change.expectedVersion + 1 && setting.enabled === change.enabled;
        if (!replay && setting.version !== change.expectedVersion) throw new WorkspaceError("conflict", "Attendance tracking changed. Read the call's setting again.");
        if (change.enabled !== setting.enabled) {
          if (callOver(c.state)) throw new WorkspaceError("conflict", "Attendance tracking can only change during a call.");
          const at = now();
          setting = { enabled: change.enabled, version: setting.version + 1 };
          await store.putAttendanceSetting(ctx.workspace, c.id, setting);
          if (setting.enabled) {
            for (const e of await store.endpoints(ctx.workspace, c.id)) if (e.state === "connected") await store.openAttendance(e, randomUUID(), at);
          } else await store.closeAttendance(ctx.workspace, c.id, at);
          const byAgent = ctx.actor.agent
            ? { id: ctx.actor.agent.id, name: ctx.actor.agent.name, of: ctx.actor.id, ofName: ctx.actor.name, ...(appointmentMark(ctx) ? { delegation: appointmentMark(ctx) } : {}) }
            : undefined;
          await events.publish(ctx, "rtc.call.attendance", { call: c.id, ...setting, ...(byAgent ? { byAgent } : {}) }, { subject: c.id });
        }
      }
      const base = { meeting: input.meeting, call: c.id, ...setting };
      if (!setting.version) return { ...base, state: "untracked", attendees: [] };
      if (!callOver(c.state)) return { ...base, state: "in_progress", attendees: [] };
      // People and agents are counted apart: an agent beside one person is not the two people a report needs (AGH-100).
      const intervals = await store.attendanceIntervals(ctx.workspace, c.id);
      const rows = summarize(intervals.filter(interval => !interval.agent)), agents = summarize(intervals.filter(interval => interval.agent));
      return rows.length >= 2 ? { ...base, state: "ready", attendees: rows, ...(agents.length && { agents }) } : { ...base, state: "insufficient", attendees: [] };
    });
  return { get: (ctx, input) => report(ctx, input), change: (ctx, input) => report(ctx, input, input) };
}
