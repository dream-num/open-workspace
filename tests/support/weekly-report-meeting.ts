// Two synthetic voices on one microphone, rendered with eSpeak NG and encoded as Ogg Opus.
// Times are seconds from the start of the audio object. The recording factory places it 1 s into the meeting.
export const weeklyReportMeeting = {
  startedAt: Date.parse("2026-11-30T15:00:00Z"),
  timeZone: "UTC",
  audio: new URL("./weekly-report-meeting.ogg", import.meta.url),
  durationMs: 8204,
  segments: [
    { type: "transcript.text.segment", id: "report", speaker: "A", start: 0, end: 3.129, text: "Bob will deliver the weekly report by Friday." },
    { type: "transcript.text.segment", id: "forecast", speaker: "B", start: 3.329, end: 5.520, text: "Prepare the staffing forecast." },
    { type: "transcript.text.segment", id: "budget", speaker: "B", start: 5.720, end: 8.004, text: "The budget review moved to noon." },
  ],
  // Leave the last passage out so the organizer can discover and replay a genuine omission.
  minutes: { items: [
    { kind: "action", text: "Deliver the weekly report", segments: ["mic-1:0"], due: { phrase: "by Friday", segmentId: "mic-1:0" } },
    { kind: "action", text: "Prepare the staffing forecast", segments: ["mic-1:1"], due: null },
  ] },
};
