import { useEffect, useRef, useState } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { serverStatus } from "@open-workspace/client-core/server";
import { download, errorText } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Download, Pencil, Play } from "@open-workspace/client-core/ui/icons";
import { minutesDocumentCommand, proposeMinutesTodos, type MeetingSummary, type RecordingView, type Transcript, type TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { useRecordingResult } from "./recording-result";
import { passageTarget, recordingTimeLabel, type ReplayClocks, type ReplayTarget } from "./recording-timeline";

const MINUTES_SUMMARY_RESOURCE = ["minutes", "summary"].join(".");

export function RecordingTime({ segment, target, play }: {
  segment: TranscriptSegment; target?: ReplayTarget; play(object: string, seconds: number): void;
}) {
  const locale = useLocale();
  return <Button icon={Play} disabled={!target} onClick={() => {
    if (target) play(target.object, target.seconds);
  }}>{recordingTimeLabel(locale, segment.startMs / 1000)}</Button>;
}

function reviewPassages(minutes: MeetingSummary, transcript: Transcript) {
  const byId = new Map(transcript.segments.map(segment => [segment.segmentId, segment]));
  const cited = minutes.structuredResult.map(item => item.evidence.flatMap(cite => {
    const segment = byId.get(cite.segmentId);
    return segment && cite.transcriptRevision === transcript.revision && segment.startMs === cite.startMs && segment.endMs === cite.endMs
      ? [segment] : [];
  }));
  const covered = new Set(cited.flat());
  return { cited, uncited: transcript.segments.filter(segment => segment.text.trim() && !covered.has(segment)) };
}

function EvidenceAccess({ minutes }: { minutes: MeetingSummary }) {
  const t = useT();
  const [person, setPerson] = useState<{ id: string; name: string }>();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), [notice, setNotice] = useState("");
  async function change(shared: boolean) {
    if (!person || busy) return;
    setBusy(true); setProblem(""); setNotice("");
    try {
      await callCapability("minutes.summary.share", { summary: minutes.id, expectedRevision: minutes.revision, user: person.id, shared });
      setNotice(t(shared ? "meet.minutes.evidenceGranted" : "meet.minutes.evidenceRemoved", { name: person.name }));
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  }
  return <details><summary>{t("meet.minutes.evidenceAccess")}</summary>
    <p>{t("meet.minutes.evidenceScope")}</p>
    <PeoplePicker kinds={["person"]} disabled={busy} label={t("meet.minutes.evidenceEmployee")} onPick={entry => { setPerson(entry); setNotice(""); setProblem(""); }}/>
    {person && <><Button disabled={busy} onClick={() => void change(true)}>{t("meet.minutes.shareEvidence", { name: person.name })}</Button>
      <Button disabled={busy} onClick={() => void change(false)}>{t("meet.minutes.unshareEvidence", { name: person.name })}</Button></>}
    {problem && <p role="alert">{problem}</p>}{notice && <p role="status">{notice}</p>}
  </details>;
}

export function RecordingMinutes({ transcript, clocks, play, target }: {
  transcript: Transcript; recording: RecordingView; clocks: ReplayClocks; play(object: string, seconds: number): void; target?: { summary: string; item: number; revision?: number; segment?: string };
}) {
  const t = useT(), mounted = useRef(false);
  const [available, setAvailable] = useState(!!target), [id, setId] = useState(target?.summary);
  const linkedItem = useRef<HTMLLIElement>(null), linkedSegment = useRef<HTMLSpanElement>(null);
  const [proposed, setProposed] = useState<number>();
  const [nativeEditor, setNativeEditor] = useState(false), [showUncited, setShowUncited] = useState(false);
  const [pending, setPending] = useState(false), [problem, setProblem] = useState<string>();
  const [draft, setDraft] = useState<{ item: number; revision: number; text: string; assigneeId?: string | null; dueDate?: string | null }>();
  const read = useRecordingResult<MeetingSummary>("minutes.summary.get", "summary", id);
  useEffect(() => {
    let live = true;
    mounted.current = true;
    void serverStatus().then(async status => {
      if (!live || !status?.modules || !("minutes" in status.modules)) return;
      setNativeEditor("exchange" in status.modules);
      if (target) return;
      const found = await callCapability<{ summary?: string; canGenerate?: boolean }>("minutes.summary.find", { transcript: transcript.id, revision: transcript.revision });
      if (live) { setId(found.summary); setAvailable(Boolean(found.summary || found.canGenerate)); }
    }).catch(() => { /* An unavailable optional module contributes no reader. */ });
    return () => { live = mounted.current = false; };
  }, [transcript.id, transcript.revision, target]);
  useEffect(() => {
    if (read.result?.state === "ready" && target) (linkedSegment.current ?? linkedItem.current)?.focus();
  }, [read.result?.id, read.result?.state, target]);
  async function propose() {
    if (!read.result?.you?.proposeTodos || pending) return;
    setPending(true); setProblem(undefined);
    try {
      const result = await callCapability<{ actions: number }>(proposeMinutesTodos.id, { summary: read.result.id, expectedRevision: read.result.revision });
      if (mounted.current) setProposed(result.actions);
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) { setPending(false); read.refresh(); } }
  }
  async function generate() {
    setPending(true); setProblem(undefined);
    try {
      const created = await callCapability<{ summary: string }>("minutes.summary.generate", { transcript: transcript.id, expectedRevision: transcript.revision });
      if (mounted.current) setId(created.summary);
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  async function save() {
    if (!id || !draft || pending) return;
    setPending(true); setProblem(undefined);
    try {
      await callCapability("minutes.summary.edit", { summary: id, expectedRevision: draft.revision, item: draft.item, text: draft.text, assigneeId: draft.assigneeId, dueDate: draft.dueDate });
      if (mounted.current) setDraft(undefined);
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) { setPending(false); read.refresh(); } }
  }
  async function createDocument() {
    const minutes = read.result;
    if (!minutes?.you?.createDocument || pending) return;
    setPending(true); setProblem(undefined);
    try {
      await callCapability(minutesDocumentCommand.id, { summary: minutes.id, expectedRevision: minutes.revision });
      void recordImplicitFeedbackSignal(minutes.id, "inserted", "meeting_minutes");
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) { setPending(false); read.refresh(); } }
  }
  async function exportText() {
    if (!id || pending) return;
    setPending(true); setProblem(undefined);
    try {
      const file = await callCapability<{ markdown: string }>("minutes.summary.export", { summary: id });
      void recordImplicitFeedbackSignal(id, "copied", "meeting_minutes");
      if (mounted.current) download(new Blob([file.markdown], { type: "text/markdown;charset=utf-8" }), "meeting-minutes.md");
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  if (!available) return null;
  const found = read.result;
  if (found && target?.revision !== undefined && target.revision !== found.revision) return <p role="alert">{t("meet.minutes.unavailable")}</p>;
  const minutes = (!transcript.recordingRef || found?.transcriptRef.workspace === transcript.recordingRef.workspace) && found?.transcriptRef.id === transcript.id &&
    found.sourceRevision === transcript.revision ? found : undefined;
  const passages = minutes?.state === "ready" ? reviewPassages(minutes, transcript) : undefined;
  return <section aria-label={t("meet.minutes.title")} className="mr-transcript mr-minutes">
    <h2>{t("meet.minutes.title")}</h2>
    {!id && <><p>{t("meet.minutes.destination")}</p>
      <Button variant="tonal" disabled={pending} onClick={() => void generate()}>{t("meet.minutes.generate")}</Button></>}
    {(problem || read.problem) && <p role="alert">{problem || read.problem}</p>}
    {minutes && <>
      <p role="status">{t(minutes.modelAccessDenied ? "meet.minutes.modelDenied" : `meet.minutes.state.${minutes.state}`)}</p>
      {minutes.state === "ready" && (minutes.structuredResult.length ? <ol className="mr-minutes-list">{minutes.structuredResult.map((item, index) =>
        <li key={index} ref={target?.item === index ? linkedItem : undefined} tabIndex={target?.item === index ? -1 : undefined}><strong>{t(`meet.minutes.kind.${item.kind}`)}</strong><p>{item.text}</p>
          {item.edited && <span>{t("meet.minutes.edited")}</span>}
          {item.kind === "action" && <>
            <p>{item.assigneeId ? <>{t("meet.minutes.owner")} <PersonChip id={item.assigneeId}/></> : item.suggestedOwner?.user
              ? <>{t("meet.minutes.proposedOwner")} <PersonChip id={item.suggestedOwner.user}/></> : t("meet.minutes.noOwner")}</p>
            {item.todo && <a href={`#/calendar/tasks/item/${encodeURIComponent(item.todo)}`}>{t("meet.minutes.openTask")}</a>}
            <p>{item.dueDate ? <>{t("meet.minutes.dueDate")} <time dateTime={item.dueDate}>{item.dueDate}</time></> : t("meet.minutes.noDate")}</p>
            {item.suggestedDue && !item.dueDate && <p>{t("meet.minutes.quotedDate", { phrase: item.suggestedDue.phrase })} {item.suggestedDue.date && <time dateTime={item.suggestedDue.date}>{item.suggestedDue.date}</time>}</p>}
          </>}
          {passages && passages.cited[index].length > 0 && <div className="mr-citations">
            <span>{t("meet.minutes.sourcePassages")}</span>
            {passages.cited[index].map(segment =>
              <span key={segment.segmentId} ref={target?.item === index && target.segment === segment.segmentId ? linkedSegment : undefined}
                tabIndex={target?.item === index && target.segment === segment.segmentId ? -1 : undefined}><RecordingTime segment={segment} target={passageTarget(clocks, segment)} play={play}/>
                {target?.item === index && <q lang={segment.language}>{segment.text}</q>}</span>)}
          </div>}
          {minutes.you?.edit && (draft?.item === index ? <div>
            <label>{t("meet.minutes.editText")}<textarea value={draft.text} disabled={pending} onChange={event => setDraft({ ...draft, text: event.target.value })}/></label>
            {item.kind === "action" && <>
              <PeoplePicker kinds={["person"]} disabled={pending} label={t("meet.minutes.chooseOwner")} onPick={person => setDraft({ ...draft, assigneeId: person.id })}/>
              {(draft.assigneeId === undefined ? item.assigneeId ?? item.suggestedOwner?.user : draft.assigneeId) && <>
                <PersonChip id={(draft.assigneeId ?? item.assigneeId ?? item.suggestedOwner?.user)!}/>
                <Button disabled={pending} onClick={() => setDraft({ ...draft, assigneeId: null })}>{t("meet.minutes.clearOwner")}</Button>
              </>}
              <label>{t("meet.minutes.dueDate")}<input type="date" disabled={pending} value={(draft.dueDate === undefined ? item.dueDate : draft.dueDate) ?? ""}
                onChange={event => setDraft({ ...draft, dueDate: event.target.value || null })}/></label>
              {item.suggestedDue?.date && <Button disabled={pending} onClick={() => setDraft({ ...draft, dueDate: item.suggestedDue!.date })}>{t("meet.minutes.useDate")}</Button>}
            </>}
            <Button variant="tonal" disabled={pending || !draft.text.trim() || draft.revision !== minutes.revision} onClick={() => void save()}>{t("meet.minutes.save")}</Button>
            <Button disabled={pending} onClick={() => { setDraft(undefined); setProblem(undefined); }}>{t("meet.minutes.cancel")}</Button>
          </div> : <Button icon={Pencil} disabled={pending || !!draft} onClick={() => setDraft({ item: index, text: item.text, revision: minutes.revision })}>
            {t(item.kind === "action" && !item.assigneeId && !item.suggestedOwner?.user ? "meet.minutes.chooseOwner" : "meet.minutes.edit")}</Button>)}
        </li>)}</ol> : <p>{t("meet.minutes.empty")}</p>)}
      {!!passages?.uncited.length && <details onToggle={event => setShowUncited(event.currentTarget.open)}>
        <summary>{t("meet.minutes.uncited", { count: passages.uncited.length })}</summary>
        {showUncited && <ol>{passages.uncited.map(segment => <li key={segment.segmentId}>
          <RecordingTime segment={segment} target={passageTarget(clocks, segment)} play={play}/>{" "}
          <span>{t("meet.transcript.endpoint", { endpoint: segment.speaker.endpointId ?? segment.sourceTrack })}</span>
          <p lang={segment.language}>{segment.text}</p>
          {segment.speaker.confirmedUserId && <p>{t("meet.transcript.confirmedSpeaker")} <PersonChip id={segment.speaker.confirmedUserId}/></p>}
        </li>)}</ol>}
      </details>}
      <div className="mr-transcript-actions">
        {nativeEditor && minutes.documentRef && <a href={`#/file/${encodeURIComponent(minutes.documentRef.id)}`}>{t("meet.minutes.openDoc")}</a>}
        {nativeEditor && minutes.you?.createDocument && <Button disabled={pending} onClick={() => void createDocument()}>{t("meet.minutes.createDoc")}</Button>}
        {minutes.you?.export && <Button variant="outlined" icon={Download} disabled={pending} onClick={() => void exportText()}>{t("meet.minutes.download")}</Button>}
        {minutes.you?.proposeTodos && <Button disabled={pending} onClick={() => void propose()}>{t("meet.minutes.proposeTasks")}</Button>}
      </div>
      {minutes.you?.shareEvidence && <EvidenceAccess key={minutes.id} minutes={minutes}/>}
      {proposed !== undefined && <p role="status">{t("meet.minutes.tasksProposed", { count: proposed })}</p>}
      {minutes.state === "ready" && <>
        <AiFeedbackControls outputId={minutes.id} outputKind="meeting_minutes"/>
        <AiFeedbackRequestBar outputId={minutes.id} outputKind="meeting_minutes" featureId="minutes"/>
      </>}
    </>}
  </section>;
}
