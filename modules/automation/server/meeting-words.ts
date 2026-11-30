/** Prose kept in a saved personal template uses the language in which the person created it. */
export interface MeetingWords {
  brief: string;
  source: string;
  followup: string;
  saveAgenda: string;
  longAgenda: string;
  reserve: string;
  longActions: string;
  onlyYou: string;
  noOpening: string;
  timeChanged: string;
  saveDraft: string;
  subject: string;
  longDraft: string;
  reportLink: string;
  reportSender: string;
  reportRecipient: string;
  reportSubject: string;
}

export const englishMeetingWords: MeetingWords = {
  brief: "Meeting brief", source: "Calendar", followup: "Meeting follow-up",
  saveAgenda: "Save this private agenda to your Drive?", longAgenda: "Review the complete draft in the agenda step of this run. Approve to save it in your private Drive.",
  reserve: "Reserve the following private calendar block for these meeting actions?", longActions: "Review all actions with this date in the minutes step of this run.",
  noOpening: "No free working-hour slot was found. Choose another date in Calendar, then acknowledge this action here.",
  timeChanged: "The reviewed slot is no longer available. Choose another time in Calendar, then acknowledge this action here.",
  onlyYou: "Only you will be on the event.", saveDraft: "Save a draft with no recipients in this mailbox?", subject: "Subject",
  longDraft: "Review the decisions and actions in the minutes step of this run. The draft contains their full text.",
  reportLink: "Paste the link to the report the employee accepted and shared with the organization agent.",
  reportSender: "The internal address assigned to the organization agent.",
  reportRecipient: "The person who should receive this report, as an email address.",
  reportSubject: "The subject the recipient will see.",
};
