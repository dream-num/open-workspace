import type { AttendanceRow } from "@open-workspace/core/call-attendance";

/** Participant names are untrusted spreadsheet cells. Quote RFC 4180 fields and neutralize formula prefixes. */
function csvCell(value: string) {
  const safe = /^\s*[=+@-]|^[\t\r\n]/u.test(value) ? "'" + value : value;
  return /[",\r\n]/u.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

export function attendanceCsv(rows: AttendanceRow[]) {
  const lines = rows.map(row => [row.user, row.name, new Date(row.firstJoinedAt).toISOString(), new Date(row.lastLeftAt).toISOString(), String(row.durationMs)].map(csvCell).join(","));
  return ["participant_id,name,first_join_utc,last_exit_utc,duration_ms", ...lines].join("\r\n") + "\r\n";
}
