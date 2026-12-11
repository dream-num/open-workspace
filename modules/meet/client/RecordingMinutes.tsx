import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { useFeatureSuite, useSession } from "@open-workspace/client-core/account";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
  subscribeDecisionEvidencePicker,
} from "@open-workspace/client-core/decision-evidence-menu";
import { DecisionStanceSlot, type DecisionStanceProposalTarget } from "@open-workspace/client-core/decision-stance-slot";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { serverStatus } from "@open-workspace/client-core/server";
import { download, errorText } from "@open-workspace/client-core/shell";
import { MaterialButton } from "@open-workspace/client-core/ui/MaterialButton";
import { Download, Pencil, Play } from "@open-workspace/client-core/ui/icons";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { API } from "@open-workspace/core/api";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { minutesDocumentCommand, proposeMinutesTodos, type MeetingSummary, type RecordingView, type Transcript, type TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import { EvidenceMenu } from "./EvidenceMenu";
import { buildMinutesItemEvidenceTarget, buildTranscriptSegmentEvidenceTarget } from "./evidence-anchor";
import { useRecordingResult } from "./recording-result";
import { passageTarget, recordingTimeLabel, type ReplayClocks, type ReplayTarget } from "./recording-timeline";

const MINUTES_SUMMARY_RESOURCE = ["minutes", "summary"].join(".");

export function RecordingTime({ segment, target, play }: {
  segment: TranscriptSegment; target?: ReplayTarget; play(object: string, seconds: number): void;
}) {
  const locale = useLocale();
  return <MaterialButton icon={Play} disabled={!target} onClick={() => {
    if (target) play(target.object, target.seconds);
  }}>{recordingTimeLabel(locale, segment.startMs / 1000)}</MaterialButton>;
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
    {person && <><MaterialButton disabled={busy} onClick={() => void change(true)}>{t("meet.minutes.shareEvidence", { name: person.name })}</MaterialButton>
      <MaterialButton disabled={busy} onClick={() => void change(false)}>{t("meet.minutes.unshareEvidence", { name: person.name })}</MaterialButton></>}
    {problem && <p role="alert">{problem}</p>}{notice && <p role="status">{notice}</p>}
  </details>;
}

export function RecordingMinutes({ transcript, recording, clocks, play, target }: {
  transcript: Transcript; recording: RecordingView; clocks: ReplayClocks; play(object: string, seconds: number): void; target?: { summary: string; item: number; revision?: number; segment?: string };
}) {
  const t = useT(), mounted = useRef(false);
  const who = useSession();
  const governanceEnabled = useFeatureSuite(FEATURE_SUITES.decisionsGovernance);
  const evidencePickerReady = useSyncExternalStore(
    subscribeDecisionEvidencePicker,
    hasDecisionEvidencePicker,
  );
  const [available, setAvailable] = useState(!!target), [id, setId] = useState(target?.summary);
  const linkedItem = useRef<HTMLLIElement>(null), linkedSegment = useRef<HTMLSpanElement>(null);
  const [proposed, setProposed] = useState<number>();
  const [nativeEditor, setNativeEditor] = useState(false), [showUncited, setShowUncited] = useState(false);
  const [pending, setPending] = useState(false), [problem, setProblem] = useState<string>();
  const [draft, setDraft] = useState<{ item: number; revision: number; text: string; assigneeId?: string | null; dueDate?: string | null }>();
  const [stanceTargets, setStanceTargets] = useState<Map<string, DecisionStanceProposalTarget>>(() => new Map());
  const [proposingItem, setProposingItem] = useState<number | null>(null);
  const [loadingDecisions, setLoadingDecisions] = useState(false);
  const [decisions, setDecisions] = useState<DecisionRecord[]>([]);
  const [selectedDecisionId, setSelectedDecisionId] = useState("");
  const [selectedOptionId, setSelectedOptionId] = useState("");
  const read = useRecordingResult<MeetingSummary>("minutes.summary.get", "summary", id);
  const loadMinutesProposals = useCallback(async (summaryId: string) => {
    if (!governanceEnabled) {
      if (mounted.current) setStanceTargets(new Map());
      return;
    }
    try {
      const res = await fetch(
        `${API}/decisions/stance-proposals?sourceKind=minutes_item&sourcePrefix=${encodeURIComponent(`${summaryId}:`)}`,
        { credentials: "include", cache: "no-store" },
      );
      if (!res.ok) return;
      const body = (await res.json()) as {
        proposals?: Array<{
          id: string;
          decisionId: string;
          optionId: string;
          optionVersion: number;
          sourceId: string;
          anchor: PinnedAnchor;
        }>;
      };
      const next = new Map<string, DecisionStanceProposalTarget>();
      for (const prop of body.proposals ?? []) {
        if (!prop.sourceId || next.has(prop.sourceId)) continue;
        next.set(prop.sourceId, {
          decisionId: prop.decisionId,
          optionId: prop.optionId,
          optionVersion: prop.optionVersion,
          proposalEvidenceId: prop.id,
          anchor: prop.anchor,
          sourceKind: "minutes",
        });
      }
      if (mounted.current) setStanceTargets(next);
    } catch {
      // Decisions module unavailable; ordinary minutes items render nothing new.
    }
  }, [governanceEnabled]);
  useEffect(() => {
    if (id) void loadMinutesProposals(id);
  }, [id, loadMinutesProposals]);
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
  async function openProposePicker(index: number) {
    setProposingItem(index);
    setLoadingDecisions(true);
    setProblem(undefined);
    try {
      const res = await callCapability<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
        states: ["open", "preparing", "ready"],
        limit: 50,
      });
      if (!mounted.current) return;
      const withOptions = res.decisions.filter((d) => d.options.length > 0);
      setDecisions(withOptions);
      if (withOptions[0]) {
        setSelectedDecisionId(withOptions[0].id);
        setSelectedOptionId(withOptions[0].options[0]?.id ?? "");
      } else {
        setSelectedDecisionId("");
        setSelectedOptionId("");
      }
    } catch (error) {
      if (mounted.current) setProblem(errorText(error));
    } finally {
      if (mounted.current) setLoadingDecisions(false);
    }
  }
  async function submitProposeItem(event: FormEvent, summary: MeetingSummary, index: number) {
    event.preventDefault();
    const dec = decisions.find((d) => d.id === selectedDecisionId);
    const opt = dec?.options.find((o) => o.id === selectedOptionId);
    if (!dec || !opt || pending) return;
    setPending(true);
    setProblem(undefined);
    try {
      const item = summary.structuredResult[index];
      const firstCite = item?.evidence?.[0];
      const sourceId = `${summary.id}:${index}`;
      const workspace = summary.transcriptRef.workspace || "default";
      const snippet = item?.text?.trim().slice(0, 240);
      const anchor: PinnedAnchor = {
        resource: { workspace, type: MINUTES_SUMMARY_RESOURCE, id: summary.id },
        anchor: {
          kind: "minutes",
          item: index,
          revision: summary.revision,
          segmentId: firstCite?.segmentId ?? `item-${index}`,
          startMs: firstCite?.startMs ?? 0,
          endMs: firstCite?.endMs ?? 0,
          href: `#/meet/minutes/${encodeURIComponent(summary.id)}`,
          ...(snippet ? { quote: { exact: snippet } } : {}),
        },
        revision: String(summary.revision),
      };
      const result = await callCapability<{
        proposal: {
          id: string;
          decisionId: string;
          optionId: string;
          optionVersion: number;
          anchor: PinnedAnchor;
        };
      }>("decisions.stance.propose", {
        decisionId: dec.id,
        optionId: opt.id,
        optionVersion: opt.currentVersion,
        sourceKind: "minutes_item",
        sourceId,
        anchor,
      });
      if (mounted.current) {
        setStanceTargets((prev) => {
          const next = new Map(prev);
          next.set(sourceId, {
            decisionId: result.proposal.decisionId,
            optionId: result.proposal.optionId,
            optionVersion: result.proposal.optionVersion,
            proposalEvidenceId: result.proposal.id,
            anchor: result.proposal.anchor,
            sourceKind: "minutes",
          });
          return next;
        });
        setProposingItem(null);
      }
    } catch (error) {
      if (mounted.current) setProblem(errorText(error));
    } finally {
      if (mounted.current) setPending(false);
    }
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
      <MaterialButton variant="filled-tonal" disabled={pending} onClick={() => void generate()}>{t("meet.minutes.generate")}</MaterialButton></>}
    {(problem || read.problem) && <p role="alert">{problem || read.problem}</p>}
    {minutes && <>
      <p role="status">{t(minutes.modelAccessDenied ? "meet.minutes.modelDenied" : `meet.minutes.state.${minutes.state}`)}</p>
      {minutes.state === "ready" && (minutes.structuredResult.length ? <ol className="mr-minutes-list">{minutes.structuredResult.map((item, index) =>
        <li key={index} ref={target?.item === index ? linkedItem : undefined} tabIndex={target?.item === index ? -1 : undefined}><strong>{t(`meet.minutes.kind.${item.kind}`)}</strong><p>{item.text}</p>
          {item.edited && <span>{t("meet.minutes.edited")}</span>}
          {item.kind === "action" && <>
            <p>{item.assigneeId ? <>{t("meet.minutes.owner")} <PersonName id={item.assigneeId}/></> : item.suggestedOwner?.user
              ? <>{t("meet.minutes.proposedOwner")} <PersonName id={item.suggestedOwner.user}/></> : t("meet.minutes.noOwner")}</p>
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
                <PersonName id={(draft.assigneeId ?? item.assigneeId ?? item.suggestedOwner?.user)!}/>
                <MaterialButton disabled={pending} onClick={() => setDraft({ ...draft, assigneeId: null })}>{t("meet.minutes.clearOwner")}</MaterialButton>
              </>}
              <label>{t("meet.minutes.dueDate")}<input type="date" disabled={pending} value={(draft.dueDate === undefined ? item.dueDate : draft.dueDate) ?? ""}
                onChange={event => setDraft({ ...draft, dueDate: event.target.value || null })}/></label>
              {item.suggestedDue?.date && <MaterialButton disabled={pending} onClick={() => setDraft({ ...draft, dueDate: item.suggestedDue!.date })}>{t("meet.minutes.useDate")}</MaterialButton>}
            </>}
            <MaterialButton variant="filled-tonal" disabled={pending || !draft.text.trim() || draft.revision !== minutes.revision} onClick={() => void save()}>{t("meet.minutes.save")}</MaterialButton>
            <MaterialButton disabled={pending} onClick={() => { setDraft(undefined); setProblem(undefined); }}>{t("meet.minutes.cancel")}</MaterialButton>
          </div> : <MaterialButton icon={Pencil} disabled={pending || !!draft} onClick={() => setDraft({ item: index, text: item.text, revision: minutes.revision })}>
            {t(item.kind === "action" && !item.assigneeId && !item.suggestedOwner?.user ? "meet.minutes.chooseOwner" : "meet.minutes.edit")}</MaterialButton>)}
          {evidencePickerReady && (
            <EvidenceMenu testId={`minutes-item-use-as-evidence-${index}`}
              onClick={() => openDecisionEvidencePicker(
                buildMinutesItemEvidenceTarget({
                  workspace: minutes.transcriptRef.workspace || who?.principal?.workspace?.id || DEFAULT_WORKSPACE,
                  summary: minutes,
                  index,
                  item,
                  title: `${t("meet.minutes.title")} · ${t(`meet.minutes.kind.${item.kind}`)}`,
                }),
              )}/>
          )}
          {governanceEnabled && (() => {
            const sourceId = `${minutes.id}:${index}`;
            const stanceTarget = stanceTargets.get(sourceId);
            if (stanceTarget) return <DecisionStanceSlot target={stanceTarget}/>;
            if (!minutes.you?.edit) return null;
            if (proposingItem === index) {
              const dec = decisions.find((d) => d.id === selectedDecisionId);
              return (
                <form onSubmit={(e) => void submitProposeItem(e, minutes, index)} data-testid={`minutes-propose-form-${index}`}>
                  {loadingDecisions ? (
                    <p role="status">{t("meet.minutes.proposeLoading")}</p>
                  ) : decisions.length === 0 ? (
                    <p data-testid={`minutes-propose-empty-${index}`}>{t("meet.minutes.proposeEmpty")}</p>
                  ) : (
                    <>
                      <label>
                        {t("meet.minutes.proposeDecision")}
                        <select
                          value={selectedDecisionId}
                          disabled={pending}
                          onChange={(e) => {
                            setSelectedDecisionId(e.target.value);
                            const found = decisions.find((d) => d.id === e.target.value);
                            setSelectedOptionId(found?.options[0]?.id ?? "");
                          }}
                        >
                          {decisions.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.question}
                            </option>
                          ))}
                        </select>
                      </label>
                      {dec && (
                        <label>
                          {t("meet.minutes.proposeOption")}
                          <select
                            value={selectedOptionId}
                            disabled={pending}
                            onChange={(e) => setSelectedOptionId(e.target.value)}
                          >
                            {dec.options.map((o) => (
                              <option key={o.id} value={o.id}>
                                {t("meet.minutes.proposeOptionVersion", { title: o.title, version: o.currentVersion })}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </>
                  )}
                  <MaterialButton type="submit" disabled={pending || loadingDecisions || !dec || !selectedOptionId}>
                    {t("meet.minutes.proposeSubmit")}
                  </MaterialButton>
                  <MaterialButton disabled={pending} onClick={() => setProposingItem(null)}>
                    {t("meet.minutes.cancel")}
                  </MaterialButton>
                </form>
              );
            }
            return (
              <MaterialButton
                disabled={pending}
                data-testid={`minutes-propose-item-${index}`}
                onClick={() => void openProposePicker(index)}
              >
                {t("meet.minutes.proposeForDecision")}
              </MaterialButton>
            );
          })()}
        </li>)}</ol> : <p>{t("meet.minutes.empty")}</p>)}
      {!!passages?.uncited.length && <details onToggle={event => setShowUncited(event.currentTarget.open)}>
        <summary>{t("meet.minutes.uncited", { count: passages.uncited.length })}</summary>
        {showUncited && <ol>{passages.uncited.map(segment => <li key={segment.segmentId}>
          <RecordingTime segment={segment} target={passageTarget(clocks, segment)} play={play}/>{" "}
          <span>{t("meet.transcript.endpoint", { endpoint: segment.speaker.endpointId ?? segment.sourceTrack })}</span>
          <p lang={segment.language}>{segment.text}</p>
          {segment.speaker.confirmedUserId && <p>{t("meet.transcript.confirmedSpeaker")} <PersonName id={segment.speaker.confirmedUserId}/></p>}
          {evidencePickerReady && recording.callId && (
            <EvidenceMenu testId={`minutes-uncited-use-as-evidence-${segment.segmentId}`}
              onClick={() => openDecisionEvidencePicker(
                buildTranscriptSegmentEvidenceTarget({
                  workspace: minutes.transcriptRef.workspace || who?.principal?.workspace?.id || DEFAULT_WORKSPACE,
                  transcript,
                  callId: recording.callId,
                  segment,
                  title: t("meet.transcript.title"),
                }),
              )}/>
          )}
        </li>)}</ol>}
      </details>}
      <div className="mr-transcript-actions">
        {nativeEditor && minutes.documentRef && <a href={`#/file/${encodeURIComponent(minutes.documentRef.id)}`}>{t("meet.minutes.openDoc")}</a>}
        {nativeEditor && minutes.you?.createDocument && <MaterialButton disabled={pending} onClick={() => void createDocument()}>{t("meet.minutes.createDoc")}</MaterialButton>}
        {minutes.you?.export && <MaterialButton variant="outlined" icon={Download} disabled={pending} onClick={() => void exportText()}>{t("meet.minutes.download")}</MaterialButton>}
        {minutes.you?.proposeTodos && <MaterialButton disabled={pending} onClick={() => void propose()}>{t("meet.minutes.proposeTasks")}</MaterialButton>}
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
