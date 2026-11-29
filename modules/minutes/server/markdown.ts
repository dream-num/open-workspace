import type { MeetingSummary } from "@open-workspace/core/call-artifacts";

// A meeting can contain URLs, inline HTML, or Markdown syntax. Its words remain literal text in the exported document.
function literal(text: string) {
  return text.replace(/\s+/gu, " ").trim().replace(/[!-/:-@\[-`{-~]/g, "\\$&");
}
function time(ms: number) {
  const whole = Math.floor(ms / 1000);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}

export function summaryMarkdown(summary: MeetingSummary): string {
  const lines = ["# Meeting minutes", "", `Transcript ${literal(summary.transcriptRef.id)}, revision ${summary.sourceRevision}`, ""];
  for (const item of summary.structuredResult) {
    lines.push(`- **${item.kind}** — ${literal(item.text)}`);
    if (item.assigneeId) lines.push("  - Confirmed owner: " + literal(item.assigneeId));
    if (item.dueDate) lines.push("  - Confirmed due date: " + literal(item.dueDate));
    for (const cite of item.evidence) lines.push(`  - ${time(cite.startMs)}–${time(cite.endMs)} · ${literal(cite.segmentId)} · v${cite.transcriptRevision}`);
  }
  return lines.join("\n") + "\n";
}
