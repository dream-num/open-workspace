import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { Bell, CalendarDays, CircleCheck, FileText, ListChecks } from "@open-workspace/client-core/ui/icons";
import type { AgentNotice } from "@open-workspace/copilot-contracts";
import { requestPage } from "@open-workspace/core/request";
import { Followup } from "./Followup";
import { HighlightCard } from "./ChatHighlights";
import { MeetingPreview } from "./MeetingPreview";

/** Only server-resolved notices can offer workspace actions. */
export function NoticeCard({ notice, refresh }: { notice: AgentNotice; refresh(): Promise<void> }) {
  const t = useT();
  const Icon = notice.highlight || notice.request ? Bell : notice.todo ? ListChecks : notice.report ? FileText
    : notice.minutes || notice.meetingRecap || notice.preparation ? CalendarDays : CircleCheck;
  return <Card className="cp-notice-card">
    {!notice.followup && <p className="cp-notice-title"><Icon size={20} aria-hidden/><UserText>{notice.title}</UserText></p>}
    {notice.todo && <a href={`#/calendar/tasks/item/${encodeURIComponent(notice.todo.id)}`}><UserText>{notice.todo.title}</UserText></a>}
    {notice.report && <a href={`#/file/${encodeURIComponent(notice.report.id)}`} target="_blank" rel="noopener noreferrer"><UserText>{notice.report.name}</UserText></a>}
    {notice.highlight && <HighlightCard key={notice.highlightRevision} id={notice.id} items={notice.highlight} revision={notice.highlightRevision} outputs={notice.highlightOutputs} refresh={refresh}/>}
    {notice.followup && <Followup key={`${notice.id}-${notice.followup.recipients.join(",")}`} notice={notice.id} mail={notice.followup}/>}
    {notice.preparation && <MeetingPreview preview={notice.preparation}/>}
    {notice.minutes && <>
      {notice.minutes.points.length > 0 && <ul>{notice.minutes.points.map((point, index) => <li key={index}><UserText>{point}</UserText></li>)}</ul>}
      {notice.minutes.todos?.map(todo => <a key={todo.id} href={`#/calendar/tasks/item/${encodeURIComponent(todo.id)}`}><UserText>{todo.title}</UserText></a>)}
      <a href={`#/file/${encodeURIComponent(notice.minutes.recording)}`} target="_blank" rel="noopener noreferrer">{t("copilot.private.meetingRecord")}</a>
    </>}
    {notice.meetingRecap && <div className="cp-meeting-recap" data-testid="meeting-recap">
      {notice.meetingRecap.title && <p className="cp-recap-title"><strong><UserText>{notice.meetingRecap.title}</UserText></strong></p>}
      {notice.meetingRecap.decisions.length > 0 && <>
        <p className="cp-recap-heading">{t("copilot.private.recapDecisions")}</p>
        <ul>{notice.meetingRecap.decisions.map((decision, index) => <li key={index}><UserText>{decision}</UserText></li>)}</ul>
      </>}
      {notice.meetingRecap.actions.length > 0 && <>
        <p className="cp-recap-heading">{t("copilot.private.recapActions")}</p>
        <ul>{notice.meetingRecap.actions.map((action, index) => <li key={action.todo ?? index}>
          {action.todo ? <a href={`#/calendar/tasks/item/${encodeURIComponent(action.todo)}`}><UserText>{action.title}</UserText></a> : <UserText>{action.title}</UserText>}
          {action.dueDate && <small> · {action.dueDate}</small>}
        </li>)}</ul>
      </>}
      {notice.meetingRecap.openQuestions && notice.meetingRecap.openQuestions.length > 0 && <>
        <p className="cp-recap-heading">{t("copilot.private.recapQuestions")}</p>
        <ul>{notice.meetingRecap.openQuestions.map((question, index) => <li key={index}><UserText>{question}</UserText></li>)}</ul>
      </>}
      <Button variant="tonal" href={notice.meetingRecap.link}>{t("copilot.private.recapOpenMinutes")}</Button>
    </div>}
    {notice.request && <Button variant="filled" href={requestPage(notice.request)}>{t("copilot.work.openRequest")}</Button>}
  </Card>;
}
