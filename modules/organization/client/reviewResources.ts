// Keep resource IDs intact for filtering and exports. Custom types can be entered without a catalog entry.
const resources = {
  "organization.accessReview.type.drive.file": "File",
  "organization.accessReview.type.sites.site": "Globe",
  "organization.accessReview.type.todos.list": "ListChecks",
  "organization.accessReview.type.todos.item": "SquareCheck",
  "organization.accessReview.type.chat.conversation": "MessageSquare",
  "organization.accessReview.type.calendar.calendar": "CalendarDays",
  "organization.accessReview.type.calendar.event": "CalendarDays",
  "organization.accessReview.type.calendar.freebusy": "Clock3",
  "organization.accessReview.type.office.part": "Table",
  "organization.accessReview.type.approvals.template": "ClipboardList",
  "organization.accessReview.type.approvals.request": "ClipboardList",
  "organization.accessReview.type.projects.project": "Flag",
  "organization.accessReview.type.projects.decision": "ListChecks",
  "organization.accessReview.type.projects.proposal": "FileText",
  "organization.accessReview.type.forms.form": "ClipboardList",
  "organization.accessReview.type.forms.response": "FileText",
  "organization.accessReview.type.recording.recording": "Video",
  "organization.accessReview.type.transcription.transcript": "FileText",
  "organization.accessReview.type.minutes.summary": "FileText",
} as const;

export const reviewResources = Object.entries(resources).map(([label, icon]) => ({
  type: label.replace(/^organization\.accessReview\.type\./, ""), label, icon,
}));
