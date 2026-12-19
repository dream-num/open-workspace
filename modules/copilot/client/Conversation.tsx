import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Answer, CodeBlock, CopyText, InsertReply } from "./Answer";
import { OutputFile } from "./OutputFile";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { appById, appName } from "@open-workspace/client-core/apps";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import { PROJECT_CAPABILITIES, type ProjectRecord } from "@open-workspace/core/projects";
import { knowledgeCapabilities } from "@open-workspace/core/knowledge";
import { composing, UserText } from "@open-workspace/client-core/text";
import { callCapability, capabilityLabel } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { createFile } from "@open-workspace/client-core/storage";
import { ADMIN_CONTEXT_PROVIDER, clearSecretaryFocus, consumeSecretaryPrompt, describeSurface, insertSurfaceDraft, providerId, surfaceDraftTarget, surfaceGeneration, watchSecretaryRequests, watchSurface } from "@open-workspace/client-core/surface";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { ArrowUp, Build, CircleAlert, CircleCheck, Clock3, CloudUpload, FileText, MessageSquare, Mic, Pencil, Pin, PinOff, Plus, Presentation, ProgressActivity, RefreshCw, ShieldCheck, SpellCheck, Stop, StopCircle, TriangleAlert, Volume2, X } from "@open-workspace/client-core/ui/icons";
import { viewerFor } from "@open-workspace/client-core/uploads";
import type { VoiceHeard } from "@open-workspace/client-core/voice";
import { MAX_COPILOT_ATTACHMENTS, PendingAttachmentTray, TurnAttachments, type PendingAttachment } from "./AttachmentCards";
import { capability, useAvailability, useOffered } from "./availability";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { DocCondense } from "./DocCondense";
import { DocDraft, type OpenDoc } from "./DocDraft";
import { DocProofread } from "./DocProofread";
import { DriveOrganizePanel, type OrganizeTarget } from "./DriveOrganizePanel";
import { DrivePdfPanel, type SelectedPdf } from "./DrivePdfPanel";
import { IllustrationDraft } from "./IllustrationDraft";
import { ImageIsolate } from "./ImageIsolate";
import { PresentationPlan, type OpenDeck } from "./PresentationPlan";
import { SheetAiCell, SheetCanvas, SheetGenerate, SheetRevise, type OpenSheet } from "./SheetAiForms";
import { SlideDraft } from "./SlideDraft";
import { SlideNarration } from "./SlideNarration";
import { SpokenDoc } from "./SpokenDoc";
import { VOICE_LIMITS, VOICE_TIDY, type VoiceEnding, type VoiceTidied } from "@open-workspace/core/voice";
import { type AgentNotice, type RunAttachment, type RunSourceSelection, COPILOT_VOICE_USE, SETUP_CONTEXT, documentBlocked, documentPassage, driveDocument, openDocument, openPresentation, openSheet, presentationBlocked, sheetBlocked, hasDriveDocuments, matchesPassage, inlineDocument, slideTextBox, slideTitle, surfaceAction, type SurfaceAction, type PromptInput, type ResolvedContext, type RunStep, type RunView } from "@open-workspace/copilot-contracts";
import { attend, read, stopReading, useReading } from "./speech";
import { AgentVoicePlayer } from "./AgentVoicePlayer";
import { AgentIntro, AgentMark } from "./AgentIntro";
import { useAgent } from "./agent-store";
import { matchesPage, pinPage, type Binding } from "./conversation-context";
import { captureContext, conversationStore, running, type Turn } from "./store";
import { proposalFor, type TidyProposal } from "./tidy";
import { MailboxQuestion, routedMailbox } from "./MailboxQuestion";
import { NoticeCard } from "./NoticeCard";
import { DocumentSources } from "./DocumentSources";
import { selections, starterProjects, type PromptToken } from "./project-references";
import { PromptField, usePromptDraft } from "./PromptDraft";
import { PromptText, SkillMenu, UsedSkills, useSkillMention } from "./SkillMention";
import { SkillIcon } from "./SkillChip";
import { ComposerMenu } from "./ComposerMenu";
import { useSkills } from "./skill-store";
import { TimeNote } from "./TimeNote";
import { SelectedSources, SourceCitations, SourcePicker } from "./TurnSources";
import { saveSourceDraft, sourceKey, takeSourceDraft, useSourceRefresh, useTurnSources, type SourceOption } from "./turn-sources";

/*
 * The conversation, as Gemini's side panel shows it (docs/ui/copilot.md): what Copilot sees of the open app, a greeting
 * with suggestions before the first question, then each turn with the person's words, the calls Copilot made as they
 * happen and its answer as it is written, a question when a call needs the person's yes, and the composer at the
 * bottom with the stop button while it works. The panel and the page both draw it.
 *
 * The composer holds the workspace's shared voice input (V2; docs/design/voice-input.md, section 7). It hands back the
 * composer's whole text with what was said put in at the cursor: sent, it goes the way a typed prompt goes at that
 * moment, a new turn or a word to the turn that is going; kept for review, it is the draft, and nothing is sent.
 *
 * With V5 the composer tidies what was said, where the organization turned that on: the words said go to the tidying
 * capability and the answer waits in the composer as a proposal the person sends or undoes (tidy.ts). And an answer
 * can be read aloud, by the button under it or, for a person who chose that, as it arrives (speech.ts).
 */

/** The shared voice input, a chunk of its own that is fetched when a composer is shown (VOI-053). */
const VoiceInput = lazy(() => import("@open-workspace/client-core/voice"));

/** What Copilot sees of the open app, checked by the server, and the selection as it is now. */
function useActiveContext(enabled: boolean) {
  const generation = useSyncExternalStore(watchSurface, surfaceGeneration);
  const provider = useMemo(() => enabled ? describeSurface().providerId : undefined, [generation, enabled]);
  const [checked, setChecked] = useState<{ generation: number; resolved: ResolvedContext | null }>();
  const [selection, setSelection] = useState<string>();
  useEffect(() => {
    let live = true;
    if (!enabled) return;
    void captureContext().then((context) => callCapability<ResolvedContext>("copilot.context.resolve", { context }))
      .then((answer) => { if (live) setChecked({ generation, resolved: answer }); }, () => { if (live) setChecked({ generation, resolved: null }); });
    return () => { live = false; };
  }, [generation, enabled]);
  // The selection moves without the surface changing: it is read again now and then while the panel is open.
  useEffect(() => {
    if (!enabled) return;
    const read = () => setSelection((describeSurface().selection as { range?: string } | undefined)?.range);
    read();
    const timer = window.setInterval(read, 1000);
    return () => window.clearInterval(timer);
  }, [generation, enabled]);
  return { resolved: enabled && checked?.generation === generation ? checked.resolved : undefined, selection, generation, provider };
}

function SourceBar({ active, source, binding, disabled, store }: {
  active: ReturnType<typeof useActiveContext>; source: Binding; binding?: Binding; disabled: boolean; store: typeof conversationStore;
}) {
  const t = useT();
  const thread = source.surface.surfaceId === "chat:thread";
  const name = thread ? t("copilot.context.thread", { name: source.name }) : source.name;
  const label = binding ? t("copilot.context.pinned", { name }) : t("copilot.context.follows", { name });
  const action = binding?.summary ? t("copilot.context.refresh") : binding ? t("copilot.context.unpin") : t("copilot.context.pin");
  const Icon = binding?.summary ? RefreshCw : binding ? PinOff : Pin;
  return <div className="cp-source-bar">
    {!binding && source.surface.moduleId !== "chat" ? <ContextChip {...active}/> :
      <p className="cp-context" role="status" data-sight="content" title={label}><span>{label}</span></p>}
    <button type="button" disabled={disabled} title={action} onClick={() => {
      if (binding?.summary) void store.refreshSummary(action);
      else store.pin(binding ? undefined : source);
    }}><Icon size={16} aria-hidden/>{action}</button>
  </div>;
}

function ContextChip({ resolved, selection }: ReturnType<typeof useActiveContext>) {
  const t = useT();
  if (resolved === undefined) return null;
  const main = resolved?.resources[0];
  const name = (main?.name ?? main?.ref.id ?? "").trim();
  const app = resolved ? appById(resolved.moduleId) : undefined;
  const appLabel = (app ? appName(app) : resolved?.moduleId ?? "").trim();
  const fallbackSight = () => appLabel ? t("copilot.sight.app", { app: appLabel }) : t("copilot.sight.page");
  const adminCtx = resolved?.adminContext;
  if (resolved && (adminCtx || resolved.providerId === ADMIN_CONTEXT_PROVIDER)) {
    const label = adminCtx?.openIncidentId ? t("copilot.sight.adminIncident", { id: adminCtx.openIncidentId })
      : adminCtx?.openAlertId ? t("copilot.sight.adminAlert", { id: adminCtx.openAlertId })
      : adminCtx?.selectedSettingKey
        ? (adminCtx.settingLocked
          ? t("copilot.sight.adminSettingLocked", { key: adminCtx.selectedSettingKey, source: adminCtx.settingSource ?? "organization" })
          : t("copilot.sight.adminSetting", { key: adminCtx.selectedSettingKey, source: adminCtx.settingSource ?? "organization" }))
      : adminCtx?.selectedUserId ? t("copilot.sight.adminUser", { id: adminCtx.selectedUserId })
      : adminCtx?.selectedDepartmentId ? t("copilot.sight.adminDepartment", { id: adminCtx.selectedDepartmentId })
      : adminCtx?.selectedGroupId ? t("copilot.sight.adminGroup", { id: adminCtx.selectedGroupId })
      : adminCtx?.selectedRoleId ? t("copilot.sight.adminRole", { id: adminCtx.selectedRoleId })
      : t("copilot.sight.adminPage", { page: adminCtx?.page ?? "admin" });
    return <p
      className="cp-context cp-context-content"
      role="status"
      data-sight={resolved.sight}
      data-admin-page={adminCtx?.page}
      data-admin-setting={adminCtx?.selectedSettingKey}
      data-admin-incident={adminCtx?.openIncidentId}
      data-admin-alert={adminCtx?.openAlertId}
    >{label}</p>;
  }
  const pdfName = ((resolved?.viewState as { pdf?: { name?: string } } | undefined)?.pdf?.name ?? name).trim();
  const folderName = ((resolved?.viewState as { folder?: { name?: string } } | undefined)?.folder?.name ?? name).trim();
  const fileName = ((resolved?.viewState as { file?: { name?: string } } | undefined)?.file?.name ?? name).trim();
  const part = (resolved?.viewState as { label?: string } | undefined)?.label;
  const text = !resolved ? t("copilot.sight.none")
    : resolved.providerId === providerId("sites", "part") && typeof resolved.contentRefs[0]?.input.path === "string"
      ? t("copilot.sitePart.selection", { label: part || resolved.contentRefs[0].input.path })
    : resolved.providerId === providerId("drive", "documents") ? t("copilot.sight.chooseDocuments")
    : resolved.providerId === providerId("drive", "document") ? (driveDocument(resolved) && name ? t("copilot.sight.driveDocument", { name }) : fallbackSight())
    : resolved.providerId === providerId("drive", "pdf") ? (pdfName ? t("copilot.sight.drivePdf", { name: pdfName }) : fallbackSight())
    : resolved.providerId === providerId("drive", "folder") ? (folderName ? t("copilot.sight.driveFolder", { name: folderName }) : fallbackSight())
    : resolved.providerId === providerId("drive", "file") ? (fileName ? t("copilot.sight.driveDocument", { name: fileName }) : fallbackSight())
    : resolved.providerId === providerId("chat", "unread") && resolved.sight === "content" ? t("copilot.sight.unreadChat")
    : resolved.providerId === providerId("chat", "conversation") && resolved.sight === "content" ? t("copilot.sight.chat")
    : resolved.providerId === providerId("projects", "detail") && resolved.sight === "content" ? t("copilot.sight.decision")
    : resolved.providerId === providerId("mail", "thread") && resolved.sight === "content" ? t("copilot.sight.mail")
    : resolved.sight === "content"
      ? (name ? (selection ? t("copilot.sight.selection", { name, range: selection }) : t("copilot.sight.content", { name })) : fallbackSight())
      : resolved.sight === "file"
        ? (name ? t("copilot.sight.file", { name }) : fallbackSight())
        : t("copilot.sight.page");
  return <p className={`cp-context cp-context-${resolved?.sight ?? "none"}`} role="status" data-sight={resolved?.sight ?? "none"}>{text}</p>;
}

const outcomeIcon = (outcome: RunStep["outcome"]) => outcome === "done" ? <CircleCheck size={18}/>
  : outcome === "running" ? <ProgressActivity size={18} className="cp-spin"/>
    : outcome === "waiting" ? <Clock3 size={18}/>
      : outcome === "conflict" ? <TriangleAlert size={18}/> : <CircleAlert size={18}/>;

function stepTitle(capability: string, scoped: boolean, t: ReturnType<typeof useT>) {
  if (capability === "office.document.create") return t("copilot.step.createOffice");
  if (capability === "office.document.export") return t("copilot.step.exportOffice");
  if (capability === "office.doc.read") return t("copilot.step.readDoc");
  if (capability === "office.doc.write") return t("copilot.step.writeDoc");
  if (capability === "office.sheet.read") return t("copilot.step.readSheet");
  if (capability === "office.sheet.write") return t("copilot.step.writeSheet");
  if (capability === "office.slide.read") return t("copilot.step.readSlides");
  if (capability === "office.slide.change") return t("copilot.step.changeSlides");
  if (capability === "office.slide.add") return t("copilot.step.addSlides");
  if (capability === "workspace.task.get") return t("copilot.step.checkTask");
  if (capability === "sites.part.read") return t("copilot.sitePart.read");
  if (capability === "projects.decision.get") return t("copilot.step.readDecision");
  if (capability === "projects.policy.listPins") return t("copilot.step.readPinnedPolicies");
  if (capability === "sites.part.replace") return t("copilot.sitePart.replace");
  if (scoped && capability === "automation.connection.read") return t("copilot.source.read");
  if (scoped && capability === knowledgeCapabilities.search.id) return t("copilot.source.search");
}

function Step({ step, labelKey, scoped = false }: { step: RunStep; labelKey?: string; scoped?: boolean }) {
  const t = useT();
  const title = stepTitle(step.capability, scoped, t);
  // A failed tool can echo a full validation report. Keep it with the
  // capability identifier while showing refusals and recovery advice inline.
  let reason = step.outcome === "done" ? undefined : step.reason;
  let diagnostic: string | undefined;
  if (reason && step.outcome === "failed") {
    if (step.capability === "automation.flow.run") reason = t("copilot.step.flowFailed");
    else if (step.capability === "automation.flow.get") reason = t("copilot.step.flowUnavailable");
    else {
      diagnostic = reason;
      reason = undefined;
    }
  }
  return <li className={`cp-step cp-step-${step.outcome}`} data-capability={step.capability}>
    <Build size={18} className="cp-step-tool"/>
    <div className="cp-step-title">
      <details>
        <summary>{title || capabilityLabel(t, step.capability, { description: step.title, key: labelKey })}</summary>
        <code>{step.capability}</code>
        {diagnostic && <code className="cp-step-diagnostic">{diagnostic}</code>}
      </details>
      {reason && <span className="cp-step-reason">{reason}</span>}
    </div>
    <span className="cp-step-outcome">{outcomeIcon(step.outcome)}{t(`copilot.step.${step.outcome}`)}</span>
  </li>;
}

/**
 * The button under an answer that reads it aloud, and stops the reading (VOI-022). Where nothing may read, it is
 * shown disabled with the reason. While it reads, it says what is reading: a speech model, or this device's voice.
 */
function ReadAloud({ run, owner }: { run: RunView; owner: symbol }) {
  const t = useT();
  const reading = useReading();
  const mine = reading.run === run.id;
  const active = mine && Boolean(reading.phase);
  const unavailable = reading.available?.state === "unavailable" ? reading.available.reason ?? t("copilot.read.unavailable") : undefined;
  const label = active ? t("copilot.read.stop") : t("copilot.read.start");
  const how = reading.engine === "device" ? t("copilot.read.speakingDevice") : reading.engine === "vendor" ? t("copilot.read.speakingVendor") : t("copilot.read.speaking");
  const status = !mine ? "" : reading.phase === "loading" ? t("copilot.read.loading")
    : reading.phase === "speaking" ? (reading.partial ? t("copilot.read.partial", { how }) : how)
      : reading.problem ? reading.reason ?? t(`copilot.read.${reading.problem}`) : "";
  return <p className="cp-read" data-reading={active ? reading.phase : undefined} data-engine={active ? reading.engine : undefined}>
    <button type="button" className="cp-icon cp-read-button" aria-label={label} aria-pressed={active} aria-disabled={!active && Boolean(unavailable)} title={!active && unavailable ? unavailable : label}
      onClick={() => { if (active) stopReading(); else if (!unavailable) void read(run, owner); }}>
      {active ? <Stop size={20} filled aria-hidden="true"/> : <Volume2 size={20} aria-hidden="true"/>}
    </button>
    <span className="cp-read-status" role="status">{status}</span>
  </p>;
}

function TurnView({ turn, target, store, sourceLabels, showFeedbackRequest }: { turn: Turn; target: boolean; store: typeof conversationStore; sourceLabels?: ReadonlyMap<string, SourceOption>; showFeedbackRequest?: boolean }) {
  const { say, answer } = store;
  const t = useT();
  const { run } = turn;
  const ask = turn.ask;
  const input = ask?.input;
  const folder = ask?.capability === "drive.folder.create" && input && typeof input === "object" ? input : undefined;
  const article = useRef<HTMLElement>(null);
  const scoped = Boolean(run.sourceSelection?.length || run.searchSources);
  const outputs = useMemo(() => {
    if (scoped || (run.state !== "done" && run.state !== "failed")) return [];
    return [...new Set(turn.parts.flatMap(part => part.kind === "step" && part.step.outcome === "done" && part.step.outputFile ? [part.step.outputFile] : []))];
  }, [scoped, run.state, turn.parts]);
  useEffect(() => {
    const element = article.current;
    if (!scoped || !element) return;
    let leave: (() => void) | undefined;
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      if (entry?.isIntersecting) leave ??= store.checkedAnswers.watch(run.id);
      else { leave?.(); leave = undefined; }
    }, { root: element.closest(".cp-scroll") });
    observer.observe(element);
    return () => { observer.disconnect(); leave?.(); };
  }, [scoped, run.id, store]);
  const [draftResult, setDraftResult] = useState<"used" | "full">();
  const [applied, setApplied] = useState<"saving" | "done" | "changed" | "failed">();
  // Reworded text goes in place of the selection, or below it as a second version (BP19, GEN-004).
  const [placed, setPlaced] = useState<"replace" | "below">("replace");
  const { passage, title, box, summary } = turn;
  const dismissed = turn.proofreading === "dismissed" || turn.summaryDiscarded;
  async function applyProposal(placement: "replace" | "below" = "replace") {
    if ((!passage && !title && !box && !summary) || applied === "saving" || applied === "done") return;
    const surface = describeSurface();
    if (summary) {
      const here = inlineDocument(surface);
      if (!here || here.workspace !== summary.workspace || here.id !== summary.id || here.revision !== summary.revision) { setApplied("changed"); return; }
    } else if (box) {
      const here = slideTextBox(surface);
      if (!here || here.workspace !== box.workspace || here.id !== box.id || here.slideId !== box.slideId || here.element !== box.element || here.revision !== box.revision) { setApplied("changed"); return; }
    } else if (title) {
      const here = slideTitle(surface);
      if (!here || here.workspace !== title.workspace || here.id !== title.id || here.slideId !== title.slideId || here.revision !== title.revision) { setApplied("changed"); return; }
    } else if (passage) {
      const here = documentPassage(surface);
      if (!here || here.workspace !== passage.workspace || !matchesPassage(passage, { id: here.id, range: here.range })) { setApplied("changed"); return; }
    }
    setApplied("saving");
    setPlaced(placement);
    try {
      if (box) {
        if (!run.context?.slideParagraphs) { setApplied("failed"); return; }
        await callCapability(capability("office.slide.change"), { id: box.id, slide: box.slideId, change: "set_text", element: box.element, paragraphs: run.context.slideParagraphs, expectedRevision: box.revision,
          ...(turn.bullets && { bullets: true }), ...(placement === "below" && { placement }) }, { idempotencyKey: "copilot-slide-text:" + run.id });
      } else if (summary) {
        await callCapability(capability("office.doc.write"), { id: summary.id, text: run.answer, mode: "summary", summaryRevision: summary.revision, beforeParagraph: summary.beforeParagraph }, { idempotencyKey: "copilot-inline-summary:" + run.id });
      } else if (title) {
        await callCapability(capability("office.slide.change"), { id: title.id, slide: title.slideId, change: "set_title", text: run.answer, expectedRevision: title.revision }, { idempotencyKey: "copilot-title:" + run.id });
      } else if (passage) await callCapability(capability("office.doc.write"), { id: passage.id, range: passage.range, mode: "selection", text: run.answer }, { idempotencyKey: "copilot-passage:" + run.id });
      setApplied("done");
      void recordImplicitFeedbackSignal(run.id, "inserted", "copilot_answer");
    } catch { setApplied("failed"); }
  }
  const working = run.state === "running" || run.state === "waiting";
  // Preview exactly what the corresponding editor will receive. Only conversation prose is Markdown.
  const review = title ? { icon: Presentation, label: t("copilot.review.title") }
    : box ? { icon: Presentation, label: t("copilot.review.slide") }
    : summary ? { icon: FileText, label: t("copilot.review.summary") }
    : turn.proofreading ? { icon: SpellCheck, label: t("copilot.review.proofread") }
    : passage ? { icon: Pencil, label: t("copilot.review.passage") }
    : turn.draftTarget ? { icon: MessageSquare, label: t("copilot.review.reply") }
    : undefined;
  const preview = review && !dismissed && run.answer.trim() ? review : undefined;
  const showOutputs = outputs.length > 0 && !dismissed && !preview;
  const actions = <>
    {run.state === "done" && run.answer.trim() && (passage || title || summary || (box && run.context?.slideParagraphs)) && !target && applied !== "done" && !dismissed && <div className="cp-card-actions">
      <Button variant="filled" disabled={applied === "saving"} onClick={() => void applyProposal()}>{t(summary ? "copilot.doc.acceptSummary" : box ? "copilot.slide.applyText" : title ? "copilot.slide.applyTitle" : turn.proofreading ? "copilot.doc.applyCorrections" : "copilot.doc.applyPassage")}</Button>
      {box && <Button variant="outlined" disabled={applied === "saving"} onClick={() => void applyProposal("below")}>{t("copilot.slide.insertBelow")}</Button>}
      {summary && <Button variant="outlined" disabled={applied === "saving"} onClick={() => store.discardSummary(run.id)}>{t("copilot.doc.discardSummary")}</Button>}
      {turn.proofreading && <Button variant="outlined" disabled={applied === "saving"} onClick={() => store.dismissCorrections(run.id)}>{t("copilot.doc.dismissCorrections")}</Button>}
    </div>}
    {applied && applied !== "saving" && <p role="status">{t(summary
      ? applied === "done" ? "copilot.doc.summarySaved" : applied === "changed" ? "copilot.doc.summaryChanged" : "copilot.doc.summaryFailed"
      : box ? applied === "done" ? placed === "below" ? "copilot.slide.textInsertedBelow" : "copilot.slide.textApplied" : applied === "changed" ? "copilot.slide.selectionChanged" : "copilot.slide.textFailed"
      : title
      ? applied === "done" ? "copilot.slide.applied" : applied === "changed" ? "copilot.slide.selectionChanged" : "copilot.slide.applyFailed"
      : applied === "done" ? "copilot.doc.applied" : applied === "changed" ? "copilot.doc.selectionChanged" : "copilot.doc.applyFailed")}</p>}
    {run.state === "done" && run.answer.trim() && turn.draftTarget && turn.draftTarget === surfaceDraftTarget() && draftResult !== "used" &&
      <div className="cp-card-actions"><Button variant="filled" onClick={() => {
        const ok = insertSurfaceDraft(turn.draftTarget!, run.answer);
        setDraftResult(ok ? "used" : "full");
        if (ok) void recordImplicitFeedbackSignal(run.id, "inserted", "copilot_answer");
      }}>{t("copilot.chat.insertReply")}</Button></div>}
    {draftResult && <p role="status">{t(draftResult === "used" ? "copilot.chat.insertedReply" : "copilot.chat.replyTooLong")}</p>}
  </>;
  return <article ref={article} className="cp-turn" data-run={run.id} data-state={run.state}>
    <TurnAttachments attachments={run.attachments}/>
    <p className="cp-prompt" data-input={run.input ?? "text"}>
      {run.input === "voice" && <span className="cp-spoken" role="img" aria-label={t("copilot.spoken")} title={t("copilot.spoken")}><Mic size={16} aria-hidden="true"/></span>}
      <PromptText run={run}/>
    </p>
    {run.voiceMessage && <AgentVoicePlayer run={run}/>}
    {working && target && run.target?.name && <p className="cp-target" role="status">{t("copilot.workingOn", { name: run.target.name })}</p>}
    <TimeNote run={run} onChoose={(text) => void say(text, "text")}/>
    <div className="cp-answer">
      {turn.parts.map((part, index) => part.kind === "step"
        ? <ul key={part.step.call} className="cp-steps" aria-label={t("copilot.steps")}><Step step={part.step} labelKey={part.labelKey} scoped={scoped}/></ul>
        : dismissed || preview ? null : <div key={part.message + index} className="cp-text">{review ? <span className="cp-passage">{part.text}</span> : <Answer text={part.text} prompt={run.prompt} attachments={run.attachments} outputs={outputs} scoped={scoped} complete={run.state === "done"}/>}</div>)}
      {showOutputs && <div className="cp-text cp-outputs">
        {run.state === "failed" && <div className="cp-failed" role="alert">
          <strong>{t("copilot.failed")}</strong> {t("copilot.output.partial")}
          {run.error && <details className="cp-ask-details">
            <summary>{t("copilot.source.details")}</summary>
            <code className="cp-step-diagnostic">{run.error}</code>
          </details>}
        </div>}
        {outputs.map(id => <OutputFile key={id} id={id}/>)}
      </div>}
      {working && !turn.parts.length && <p className="cp-thinking" role="status"><ProgressActivity size={18} className="cp-spin"/>{t("copilot.thinking")}</p>}
      {preview && <Card className="cp-notice-card cp-review">
        <p className="cp-notice-title"><preview.icon size={20} aria-hidden/>{preview.label}</p>
        <div className="cp-text">
          {turn.bullets && run.context?.slideParagraphs
            ? <ul className="cp-passage">{run.context.slideParagraphs.map((line, index) => <li key={index}>{line.join("")}</li>)}</ul>
            : <span className="cp-passage">{run.answer}</span>}
        </div>
        {actions}
      </Card>}
    </div>
    {run.flowDraft && <a className="cp-chip cp-flow-preview" href={`#/flows/f/${encodeURIComponent(run.flowDraft)}`}>{t("copilot.flow.previewDraft")}</a>}
    {turn.proofreading && run.state === "done" && !run.answer && <p role="status">{t("copilot.doc.noCorrections")}</p>}
    <UsedSkills run={run}/>
    <SourceCitations citations={run.sourceCitations} sources={sourceLabels}/>
    {!working && !dismissed && run.answer.trim() && <>
      <div className="cp-turn-actions">
        <ReadAloud run={run} owner={store.voiceOwner}/>
        <CopyText kind="answer" text={run.answer} onCopy={() => void recordImplicitFeedbackSignal(run.id, "copied", "copilot_answer")}/>
        <AiFeedbackControls outputId={run.id} outputKind="copilot_answer"/>
      </div>
      {showFeedbackRequest && <AiFeedbackRequestBar
        outputId={run.id}
        outputKind="copilot_answer"
        featureId="copilot"
        skillId={run.skills?.[0]?.id}
      />}
    </>}
    {turn.ask && <Card className="cp-notice-card cp-ask" role="alertdialog" aria-label={t("copilot.ask.title")}>
      <p className="cp-notice-title"><ShieldCheck size={20} aria-hidden/>{t("copilot.ask.title")}</p>
      <p className="cp-ask-what">
        {capabilityLabel(t, turn.ask.capability, { input, description: run.steps.find(step => step.call === turn.ask?.call)?.title })}
        {folder && "name" in folder && typeof folder.name === "string" && <> · <UserText>{folder.name}</UserText></>}
      </p>
      <p className="cp-ask-effect">{t(turn.ask.effect === "destructive" ? "copilot.ask.destructive" : turn.ask.capability === capability("organization.invitation.create") ? "copilot.ask.invitation" : turn.ask.effect === "write" ? "copilot.ask.write" : "copilot.ask.external")}</p>
      {turn.run.context?.providerId === SETUP_CONTEXT && turn.ask.input !== undefined && <div className="cp-text"><CodeBlock language="json" source={JSON.stringify(turn.ask.input, null, 2)} complete/></div>}
      <details className="cp-ask-details"><summary>{t("copilot.source.details")}</summary><code>{turn.ask.capability}</code></details>
      <div className="cp-ask-actions">
        <Button variant="outlined" onClick={() => void answer(turn, false)}>{t("copilot.ask.deny")}</Button>
        <Button variant="filled" onClick={() => void answer(turn, true)}>{t("copilot.ask.allow")}</Button>
      </div>
      {/* The question is a request (AP3): it is decided here, on its page, or on a phone, by the same decision. */}
      <p className="cp-ask-elsewhere">{t("copilot.ask.elsewhere")} <a href={turn.ask.link ?? `#/requests/${encodeURIComponent(turn.ask.id)}`}>{t("copilot.ask.open")}</a></p>
    </Card>}
    {run.state === "failed" && !showOutputs && <p className="cp-failed" role="alert"><strong>{t("copilot.failed")}</strong> {run.error}</p>}
    {run.state === "done" && run.error && <p className="cp-note" role="note">
      {run.sourceSelection?.some(s => s.kind === "project") && !run.sourceCitations?.some(c => c.kind === "project")
        ? t("copilot.project.cannotVerify") : run.error}
    </p>}
    {run.state === "cancelled" && <p className="cp-note" role="note">{t("copilot.cancelled")}</p>}
  </article>;
}

/** What to ask first, by what is open. */
function suggestionsFor(resolved: ResolvedContext | null | undefined) {
  if (resolved?.providerId === providerId("drive", "documents")) return hasDriveDocuments(resolved) ? ["referenceDocuments"] : [];
  if (resolved?.providerId === providerId("drive", "document")) return driveDocument(resolved) ? ["summarizeDriveDocument"] : ["whatCanYouDo"];
  if (inlineDocument(resolved) && resolved?.resources[0]?.may.edit) return ["inlineDocumentSummary", "summarizeFile", "whatCanYouDo"];
  if (documentPassage(resolved)) return resolved?.resources[0]?.may.edit ? ["summarizePassage", "suggestRewrite", "proofreadPassage"] : ["summarizePassage"];
  if (resolved?.providerId === providerId("chat", "unread") && resolved.contentRefs.some(ref => ref.capability === capability("chat.message.list") && ref.input.unreadOnly === true))
    return ["summarizeUnreadChat"];
  if (resolved?.providerId === providerId("chat", "conversation") && resolved.contentRefs.some(ref => ref.capability === capability("chat.message.list"))) {
    const view = resolved.viewState as { canDraftReply?: boolean } | undefined;
    return view?.canDraftReply ? ["summarizeChat", "summarizeChatWithDocuments", "draftChatReply"] : ["summarizeChat", "summarizeChatWithDocuments"];
  }
  if (resolved?.providerId === providerId("mail", "thread") && resolved.contentRefs.some(ref => ref.capability === capability("mail.thread.get"))) {
    const view = resolved.viewState as { canDraftReply?: boolean } | undefined;
    return view?.canDraftReply ? ["summarizeConversation", "draftReply"] : ["summarizeConversation"];
  }
  if (resolved?.sight === "content" && resolved.providerId === providerId("office", "slide") &&
      resolved.contentRefs.some(ref => ref.capability === capability("office.slide.read") && typeof ref.input.slideId === "string")) {
    if (slideTextBox(resolved) && resolved.resources[0]?.may.edit) return ["reviseSlideText", "bulletSlideText", "summarizeSlide", "summarizeFile"];
    return slideTitle(resolved) && resolved.resources[0]?.may.edit ? ["summarizeSlide", "suggestSlideTitle", "summarizeFile"] : ["summarizeSlide", "summarizeFile", "whatCanYouDo"];
  }
  if (resolved?.sight === "content" && resolved.providerId.endsWith(".sheet")) return ["summarizeSheet", "totalRow", "explainSelection"];
  if (resolved?.sight === "content" || resolved?.sight === "file") return ["summarizeFile", "whatCanYouDo"];
  return ["whatCanYouDo", "recentFiles", "newSheet"];
}

interface PrivateThread {
  session: string; generation?: number; store: typeof conversationStore; notices: AgentNotice[]; refresh(): Promise<void>;
  recorder(selection: RunSourceSelection[], sent: () => void): ReactNode;
}

export function Conversation({ wide = false, onAgent: _onAgent, setupStore, privateThread }: {
  wide?: boolean; onAgent?: () => void; setupStore?: typeof conversationStore; privateThread?: PrivateThread;
}) {
  const store = privateThread?.store ?? setupStore ?? conversationStore;
  const { say, stop, dismissError, uploadFolder, useConversation } = store;
  const t = useT();
  const who = useSession();
  const conversation = useConversation();
  const available = useAvailability();
  const setupNeeded = available?.state === "not_enabled" || available?.state === "not_configured";
  const prompt = usePromptDraft(edited);
  const { text: draft, tokens, field } = prompt;
  const [plusOpen, setPlusOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const identity = sessionScope(who);
  const scope = !setupStore && identity && who?.principal?.workspace?.role !== "guest"
    ? JSON.stringify([identity, privateThread?.session ?? "regular", privateThread?.generation ?? 0]) : undefined;
  const hasSources = conversation.turns.some(turn => turn.run.sourceSelection?.length || turn.run.searchSources);
  const showsNotice = privateThread?.notices.some(notice => notice.preparation || notice.minutes || notice.todo || notice.followup || notice.report || notice.highlight);
  useSourceRefresh(hasSources ? store.checkedAnswers : undefined, showsNotice ? privateThread?.refresh : undefined);
  const turnSources = useTurnSources(scope, plusOpen || picking || hasSources || draft.includes("@"));
  const { setSelected } = turnSources;
  const { text: outgoing, refs } = prompt.serialized();
  const [exitAfter, setExitAfter] = useState(store.exitedProject.current);
  const previousRun = conversation.turns.at(-1)?.run;
  const inherited = previousRun && exitAfter !== previousRun.id ? previousRun.sourceSelection?.filter(item => item.kind === "project") ?? [] : [];
  const projects: RunSourceSelection[] = refs.length ? selections(refs, outgoing)
    : inherited.map(({ projectId, linkedSince }) => ({ kind: "project", projectId, linkedSince }));
  const limited = turnSources.selected.length > 0 || projects.length > 0;
  const selection = [...turnSources.selected, ...projects];
  const page = useActiveContext(!setupStore && !privateThread && !limited);
  // Only offer actions that can use this conversation's source. A pin can outlive the page it came from.
  const active = conversation.binding && page.resolved && !matchesPage(conversation.binding, page.resolved)
    ? { ...page, resolved: undefined, provider: undefined, selection: undefined }
    : page;
  // A presentation from instructions (BP19), in a presentation: offered where the person may edit it and it is saved on
  // the collaboration service, and shown disabled with the reason otherwise. The form, once open, keeps the
  // presentation it was opened on, whatever the panel resolves meanwhile, so that editing the deck loses no plan.
  const [planning, setPlanning] = useState<
    | { form: "deck" | "slide" | "narrate" | "slideImage" | "slideIsolate"; deck: OpenDeck }
    | { form: "doc" | "speak" | "docImage" | "proofread" | "condense" | "docIsolate"; doc: OpenDoc }
    | { form: "sheetGenerate" | "sheetRevise" | "sheetAiCell" | "sheetCanvas"; sheet: OpenSheet }
    | { form: "drivePdfAsk" | "drivePdfSpoken"; pdf: SelectedPdf }
    | { form: "driveOrganize"; target: OrganizeTarget }
  >();
  const inSlides = !setupStore && !privateThread && active.resolved?.moduleId === "office" && active.resolved.providerId === providerId("office", "slide");
  const deck = inSlides ? openPresentation(active.resolved) : undefined;
  const blockedDeck = inSlides ? presentationBlocked(active.resolved) : undefined;
  const protectedDeck = inSlides && active.resolved?.resources[0]?.protected === true;
  const generation = useOffered(capability("office.presentation.outline"));
  const generationReason = generation !== true ? generation || t("copilot.deck.unavailable") : blockedDeck ? t(`copilot.deck.blocked.${blockedDeck}`) : undefined;
  // Per-slide narration (BP19; GEN-008): readers and editors may narrate collaborative, non-protected decks.
  const slideNarration = useOffered(capability("office.slide.narrate"));
  const slideNarrationBlocked = protectedDeck ? "protected" : blockedDeck === "unsaved" || blockedDeck === "standalone" ? blockedDeck : undefined;
  const slideNarrationReason = slideNarration !== true
    ? slideNarration || t("copilot.slideNarration.unavailable")
    : slideNarrationBlocked ? t(`copilot.slideNarration.blocked.${slideNarrationBlocked}`) : undefined;
  const slideImageOffered = useOffered(capability("office.slide.illustrate"));
  const slideImageReason = slideImageOffered !== true
    ? slideImageOffered || t("copilot.illustration.unavailable")
    : protectedDeck ? t("copilot.illustration.blocked.protected")
    : blockedDeck ? t(`copilot.deck.blocked.${blockedDeck}`) : undefined;
  const imageIsolateOffered = useOffered(capability("office.image.isolate"));
  const slideIsolateReason = imageIsolateOffered !== true
    ? imageIsolateOffered || t("copilot.imageIsolate.unavailable")
    : protectedDeck ? t("copilot.illustration.blocked.protected")
    : blockedDeck ? t(`copilot.deck.blocked.${blockedDeck}`) : undefined;
  // A document from instructions and style (BP19; GEN-005, GEN-006), plus proofreading & condensing (BP28; SAI-005, SAI-006).
  const inDocs = !setupStore && !privateThread && active.resolved?.moduleId === "office" &&
    (active.resolved.providerId === providerId("office", "doc") || active.resolved.providerId === providerId("office", "smartdoc"));
  const openDoc = inDocs ? openDocument(active.resolved) : undefined;
  const blockedDoc = inDocs ? documentBlocked(active.resolved) : undefined;
  const docGeneration = useOffered(capability("office.doc.draft"));
  const docGenerationReason = docGeneration !== true
    ? docGeneration || t("copilot.docDraft.unavailable")
    : blockedDoc ? t(`copilot.docDraft.blocked.${blockedDoc}`) : undefined;
  // Spoken documents (BP19; GEN-007): readers with export permission and editors may listen to non-protected docs.
  const spokenDoc = useOffered(capability("office.doc.speak"));
  const spokenDocBlocked = blockedDoc === "protected" || blockedDoc === "unsaved" || blockedDoc === "standalone" ? blockedDoc : undefined;
  const spokenDocReason = spokenDoc !== true
    ? spokenDoc || t("copilot.spokenDoc.unavailable")
    : spokenDocBlocked ? t(`copilot.spokenDoc.blocked.${spokenDocBlocked}`) : undefined;
  const docImageOffered = useOffered(capability("office.doc.illustrate"));
  const docImageReason = docImageOffered !== true
    ? docImageOffered || t("copilot.illustration.unavailable")
    : blockedDoc ? t(`copilot.docDraft.blocked.${blockedDoc}`) : undefined;
  const docIsolateReason = imageIsolateOffered !== true
    ? imageIsolateOffered || t("copilot.imageIsolate.unavailable")
    : blockedDoc ? t(`copilot.docDraft.blocked.${blockedDoc}`) : undefined;
  // Spreadsheet assistant panel actions (BP28; SAI-001 to SAI-004): generate table, revise selection, =AI(), canvas.
  const inSheets = !setupStore && !privateThread && active.resolved?.moduleId === "office" && active.resolved.providerId === providerId("office", "sheet");
  const currentSheet = inSheets ? openSheet(active.resolved) : undefined;
  const blockedSheet = inSheets ? sheetBlocked(active.resolved) : undefined;
  const sheetAiOffered = useOffered(capability("office.sheet.ai.cell"));
  const sheetAiReason = sheetAiOffered !== true
    ? sheetAiOffered || t("copilot.sheetAi.unavailable")
    : blockedSheet ? t(`copilot.sheetAi.blocked.${blockedSheet}`) : undefined;
  // Drive AI side panel actions (BP32; DRV-BP-001 to DRV-BP-004): PDF Q&A, spoken PDF summary, and AI Drive organization.
  const inDrive = !setupStore && !privateThread && active.resolved?.moduleId === "drive";
  const driveViewState = inDrive ? (active.resolved?.viewState as {
    pdf?: { id?: string; name?: string };
    folder?: { id?: string; name?: string };
    folderId?: string | null;
    folderName?: string;
    fileIds?: string[];
  } | undefined) : undefined;
  const selectedPdf: SelectedPdf | undefined = inDrive && active.resolved?.providerId === providerId("drive", "pdf") && driveViewState?.pdf?.id
    ? { id: driveViewState.pdf.id, name: driveViewState.pdf.name || active.resolved.resources[0]?.name || driveViewState.pdf.id }
    : undefined;
  const protectedDrivePdf = Boolean(selectedPdf && active.resolved?.resources[0]?.protected === true);
  const drivePdfAskOffered = useOffered(capability("drive.pdf.ask"));
  const drivePdfAskReason = drivePdfAskOffered !== true
    ? drivePdfAskOffered || t("copilot.drivePdf.unavailable")
    : protectedDrivePdf ? t("copilot.drivePdf.protected") : undefined;
  const drivePdfSpokenOffered = useOffered(capability("drive.pdf.spoken"));
  const drivePdfSpokenReason = drivePdfSpokenOffered !== true
    ? drivePdfSpokenOffered || t("copilot.drivePdf.spokenUnavailable")
    : protectedDrivePdf ? t("copilot.drivePdf.protected") : undefined;
  const driveOrganizeOffered = useOffered(capability("drive.ai.organize.preview"));
  const driveOrganizeReason = driveOrganizeOffered !== true
    ? driveOrganizeOffered || t("copilot.driveOrganize.unavailable")
    : undefined;
  const driveOrganizeTarget: OrganizeTarget | undefined = inDrive ? {
    folderId: driveViewState?.folder?.id ?? driveViewState?.folderId ?? null,
    folderName: driveViewState?.folder?.name ?? driveViewState?.folderName,
    ...(driveViewState?.fileIds?.length ? { fileIds: driveViewState.fileIds } : {}),
  } : undefined;
  const [sources, setSources] = useState<{ generation: number; ids: string[] }>();
  const documents = sources?.generation === active.generation ? sources.ids : [];
  const editor = active.resolved;
  const mailbox = editor?.moduleId === "mail" && ["mail:mailbox", "mail:conversation"].includes(editor.surfaceId) ? routedMailbox() : undefined;
  const currentDoc = !conversation.binding && editor && (editor.providerId === providerId("office", "doc") || editor.providerId === providerId("office", "smartdoc")) ? editor.resources[0]?.ref.id : undefined;
  // Whether the draft holds words the person said and kept to review: sent after editing, it is still a spoken prompt.
  const [dictated, setDictated] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const previousGeneration = useRef(store.generation);
  useEffect(() => {
    if (!scope) return;
    const saved = takeSourceDraft(scope);
    // The account can resolve after an app has supplied a prompt or the person has started typing.
    if (draft) return;
    if (!saved) {
      const pending = store.draft.current;
      if (pending?.scope === scope) {
        prompt.reset(pending.text, pending.tokens);
        setDictated(pending.dictated);
        setSelected(pending.selected.filter(s => s.kind !== "project"));
      }
      return;
    }
    if (saved.session) {
      void store.open(saved.session);
      previousGeneration.current = store.generation;
    }
    prompt.reset(saved.text, saved.tokens);
    setDictated(saved.dictated);
    setSelected(saved.selected.filter(s => s.kind !== "project"));
    setPicking(true);
  }, [scope, setSelected, store]);
  const beforeAuthorize = () => {
    if (!scope) throw new Error(t("copilot.source.saveFailed"));
    try { saveSourceDraft({ scope, session: privateThread ? undefined : conversation.session, text: draft, tokens, dictated, selected: turnSources.selected }); }
    catch { throw new Error(t("copilot.source.saveFailed")); }
  };
  // A tidied transcript waiting to be sent or undone, and whether the model is still at it (VOI-013).
  const [proposal, setProposal] = useState<TidyProposal>();
  const [tidying, setTidying] = useState(false);
  // Raised by whatever settles the composer's text, so that a tidying answer that comes after it is dropped.
  const settled = useRef(0);
  // While this view shows the conversation, a new answer may be read aloud; when it goes, the reading ends.
  useEffect(() => attend(store.voiceOwner), [store]);
  const plusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!plusOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!plusRef.current?.contains(event.target as Node)) setPlusOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setPlusOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [plusOpen]);
  const end = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const going = running(conversation);
  const { agent } = useAgent();
  const { skills: loadedSkills } = useSkills();
  const starterSkills = useMemo(
    () => (setupStore ? [] : (loadedSkills ?? []).filter((skill) => skill.active).slice(0, 2)),
    [loadedSkills, setupStore],
  );
  const promptLabel = going ? t("copilot.steerPlaceholder") : agent ? t("copilot.askNamed", { name: agent.name }) : t("copilot.askPlaceholder");
  const last = conversation.turns.at(-1);
  // A completed answer can add review actions after the last text delta.
  useEffect(() => { if (!privateThread || atEnd.current) end.current?.scrollIntoView?.({ block: "end" }); }, [last?.parts.length, last?.run.answer.length, last?.run.state, last?.ask, conversation.turns.length, conversation.pending, privateThread?.notices.at(-1)?.id]);
  const open = new Set(active.resolved?.resources.map((entry) => entry.ref.id) ?? []);
  const driveSelection = !conversation.binding && active.provider === providerId("drive", "documents");
  const unavailable = Boolean(available) || (!going && driveSelection && !hasDriveDocuments(active.resolved));
  const blocked = unavailable || Boolean(conversation.pending);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const attachmentsRef = useRef<PendingAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const [attachmentNotice, setAttachmentNotice] = useState<string>();
  const [drivePickerOpen, setDrivePickerOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewUrlsRef = useRef(new Set<string>());

  const revokePreview = (url?: string) => {
    if (!url || !previewUrlsRef.current.has(url)) return;
    URL.revokeObjectURL(url);
    previewUrlsRef.current.delete(url);
  };
  const clearAttachments = () => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current.clear();
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachmentNotice(undefined);
  };
  const removeAttachment = (key: string) => {
    const existing = attachmentsRef.current.find((item) => item.key === key);
    if (existing?.localPreviewUrl) revokePreview(existing.localPreviewUrl);
    setAttachments((current) => current.filter((item) => item.key !== key));
    setAttachmentNotice(undefined);
  };
  useEffect(() => () => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current.clear();
  }, []);

  function settleVoice() {
    settled.current += 1;
    setProposal(undefined);
    setTidying(false);
  }
  function resetComposer(text: string, chips: PromptToken[] = []) {
    settleVoice();
    prompt.reset(text, chips);
    setDictated(false);
    setSelected([]);
    setSources(undefined);
    setPicking(false);
    setDrivePickerOpen(false);
    clearAttachments();
  }
  useEffect(() => {
    if (previousGeneration.current === store.generation) return;
    previousGeneration.current = store.generation;
    resetComposer("");
  }, [store, store.generation, setSelected]);

  // Wait for the scoped draft above before filling an empty composer. Explicit questions still replace it.
  const sessionReady = who !== undefined;
  useEffect(() => {
    if (setupStore || privateThread || !sessionReady) return;
    const take = () => {
      const requested = consumeSecretaryPrompt();
      if (requested !== undefined) {
        if (typeof requested === "object" && "summarize" in requested) {
          atEnd.current = true;
          void say(requested.prompt, "text", undefined, undefined, { attachments: [requested.summarize], summarizeAttachment: true });
        } else if (typeof requested === "object" && requested.projects?.length) {
          store.startOver();
          previousGeneration.current = store.generation;
          const initial = starterProjects(requested.projects, requested.starter);
          resetComposer(initial.text, initial.tokens);
        } else if (typeof requested === "object") prompt.fillIfEmpty(requested.starter);
        else if (requested) resetComposer(requested);
        requestAnimationFrame(prompt.focus);
      }
    };
    take();
    const stopWatch = watchSecretaryRequests(take);
    return () => { stopWatch(); clearSecretaryFocus(); };
  }, [setupStore, privateThread, sessionReady, setSelected, say]);

  const sessionKey = `${privateThread?.session ?? conversation.session ?? ""}:${privateThread?.generation ?? 0}`;
  const prevSessionKey = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKey.current !== sessionKey) {
      prevSessionKey.current = sessionKey;
      clearAttachments();
      setDrivePickerOpen(false);
    }
  }, [sessionKey]);

  const offerSources = Boolean(scope) && !going;
  const sourceConflict = attachments.length || documents.length ? t("copilot.source.removeFiles") : undefined;
  const unavailableProject = !refs.length && inherited.length > 0 && previousRun?.state === "done" &&
    !previousRun.sourceCitations?.some(c => c.kind === "project");
  const hasConnection = turnSources.selected.some(s => s.kind === "connection");
  const projectConflict = unavailableProject || (projects.length > 0 && (sourceConflict || hasConnection));
  const tooManySources = selection.length > CONTEXT_MAX_RESOURCES;
  const attachmentsAllowed = !setupStore && !limited;
  const canAttach = attachmentsAllowed && !blocked && !submitting && !going;
  useEffect(() => {
    if (!attachmentsAllowed && attachmentsRef.current.length > 0) clearAttachments();
  }, [attachmentsAllowed]);

  const existingAttachmentIds = useMemo(
    () => new Set(attachments.map((item) => item.id).filter((id): id is string => Boolean(id))),
    [attachments],
  );
  useEffect(() => {
    if (!scope || privateThread || previousGeneration.current !== store.generation) return;
    // Never offer an in-flight question twice or silently drop a file it depends on.
    store.draft.current = !submitting && !attachments.length && !documents.length && (draft || limited)
      ? { scope, text: draft, tokens, dictated, selected: turnSources.selected } : undefined;
  }, [store, scope, privateThread, submitting, draft, tokens, dictated, limited, turnSources.selected, attachments.length, documents.length]);
  const hasUploadingAttachments = attachments.some((item) => item.uploading);
  const readyAttachments: RunAttachment[] = useMemo(
    () => attachments
      .filter((item): item is PendingAttachment & { id: string } => !item.uploading && !item.error && Boolean(item.id))
      .map((item) => ({
        id: item.id,
        name: item.name,
        kind: item.kind,
        ...(item.mediaType ? { mediaType: item.mediaType } : {}),
        ...(typeof item.size === "number" ? { size: item.size } : {}),
      })),
    [attachments],
  );

  async function uploadLocalFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length || !canAttach) return;
    setAttachmentNotice(undefined);
    const remaining = MAX_COPILOT_ATTACHMENTS - attachmentsRef.current.length;
    if (remaining <= 0) {
      setAttachmentNotice(t("copilot.attachments.maxReached", { max: MAX_COPILOT_ATTACHMENTS }));
      return;
    }
    const accepted = list.slice(0, remaining);
    if (list.length > remaining) {
      setAttachmentNotice(t("copilot.attachments.maxTrimmed", { max: MAX_COPILOT_ATTACHMENTS }));
    }
    const batch = accepted.map((file) => {
      const name = file.name || `${t("copilot.attachments.pastedImage")} ${new Date().toISOString().slice(0, 19).replace("T", " ")}.png`;
      const isImage = viewerFor({ name, mediaType: file.type }) === "image";
      const localPreviewUrl = isImage ? URL.createObjectURL(file) : undefined;
      if (localPreviewUrl) previewUrlsRef.current.add(localPreviewUrl);
      const entry: PendingAttachment = {
        key: `att-${crypto.randomUUID()}`,
        name,
        kind: "upload",
        ...(file.type ? { mediaType: file.type } : {}),
        size: file.size,
        ...(localPreviewUrl ? { localPreviewUrl } : {}),
        uploading: true,
      };
      return { file, name, isImage, entry };
    });
    const nextPlaceholders = batch.map((item) => item.entry);
    attachmentsRef.current = [...attachmentsRef.current, ...nextPlaceholders];
    setAttachments((current) => [...current, ...nextPlaceholders]);

    let folder: string;
    try {
      folder = await uploadFolder();
    } catch (failure) {
      const reason = errorText(failure);
      const failedKeys = new Set(batch.map((item) => item.entry.key));
      setAttachments((current) => current.map((item) => failedKeys.has(item.key) ? { ...item, uploading: false, error: reason } : item));
      return;
    }

    const thumbs = batch.some((item) => item.isImage)
      ? await import("@open-workspace/client-core/thumbnails")
      : undefined;

    for (const item of batch) {
      // Skip if the user removed this attachment while earlier files were uploading.
      if (!attachmentsRef.current.some((entry) => entry.key === item.entry.key)) continue;
      try {
        const preview = item.isImage && thumbs ? await thumbs.imageThumbnail(item.file) : undefined;
        const made = await createFile("upload", folder, { name: item.name, blob: item.file, preview });
        setAttachments((current) => current.map((entry) => entry.key === item.entry.key
          ? {
            ...entry,
            id: made.id,
            name: made.name,
            kind: made.kind,
            mediaType: made.mediaType ?? entry.mediaType,
            size: made.size ?? item.file.size,
            uploading: false,
            error: undefined,
          }
          : entry));
      } catch (failure) {
        const reason = errorText(failure);
        setAttachments((current) => current.map((entry) => entry.key === item.entry.key
          ? { ...entry, uploading: false, error: reason }
          : entry));
      }
    }
  }

  const addDriveFiles = (picked: WorkspaceFile[]) => {
    if (!picked.length || !canAttach) return;
    setAttachmentNotice(undefined);
    const seen = new Set(attachmentsRef.current.map((item) => item.id).filter(Boolean));
    const unique = picked.filter((file) => !seen.has(file.id));
    if (!unique.length) return;
    const remaining = MAX_COPILOT_ATTACHMENTS - attachmentsRef.current.length;
    if (remaining <= 0) {
      setAttachmentNotice(t("copilot.attachments.maxReached", { max: MAX_COPILOT_ATTACHMENTS }));
      return;
    }
    const accepted = unique.slice(0, remaining);
    if (unique.length > remaining) {
      setAttachmentNotice(t("copilot.attachments.maxTrimmed", { max: MAX_COPILOT_ATTACHMENTS }));
    }
    const added: PendingAttachment[] = accepted.map((file) => ({
      key: `drive-${file.id}`,
      id: file.id,
      name: file.name,
      kind: file.kind,
      ...(file.mediaType ? { mediaType: file.mediaType } : {}),
      ...(typeof file.size === "number" ? { size: file.size } : {}),
      uploading: false,
    }));
    attachmentsRef.current = [...attachmentsRef.current, ...added];
    setAttachments((current) => [...current, ...added]);
  };

  const hasDraggedFiles = (dt: DataTransfer | null) => Boolean(dt && Array.from(dt.types).includes("Files"));
  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  };
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };
  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach || dragDepth.current === 0) return;
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  };
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    if (event.dataTransfer.files?.length) void uploadLocalFiles(event.dataTransfer.files);
  };
  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    const pasted = event.clipboardData.getData("text/plain").trim();
    const element = field.current;
    if (element && offerSources && !sourceConflict && !hasConnection && /^(https?:\/\/|#\/projects\/p\/)/.test(pasted) && URL.canParse(pasted, location.href)) {
      const url = new URL(pasted, location.href);
      const id = /^#\/projects\/p\/([\w-]+)(?:\?.*)?$/.exec(url.hash)?.[1];
      if (id && url.origin === location.origin && url.pathname === location.pathname) {
        event.preventDefault();
        const { selectionStart: start, selectionEnd: end } = element;
        const generation = store.generation;
        void callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalGet, { projectId: id }).catch(() => undefined).then(project => {
          if (field.current !== element || element.value !== draft || store.generation !== generation) return;
          if (project?.id === id) prompt.replace(start, end, "@" + project.title + " ", { kind: "project", projectId: id });
          else prompt.replace(start, end, pasted);
        });
        return;
      }
    }
    if (!canAttach) return;
    const dt = event.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files?.length) {
      for (const file of Array.from(dt.files)) files.push(file);
    } else if (dt.items?.length) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }
    if (!files.length) return;
    if (!dt.getData("text/plain")) event.preventDefault();
    void uploadLocalFiles(files);
  };

  // How often the composer itself sent: the voice input is made anew then, see below.
  const [sends, setSends] = useState(0);
  const canSendAttachments = !going && readyAttachments.length > 0;
  const canSubmit = !tooManySources && !projectConflict && !blocked && !submitting && !hasUploadingAttachments && (Boolean(draft.trim()) || canSendAttachments) && (going || turnSources.ready);
  const deliver = (text: string, input: PromptInput, action?: SurfaceAction, sources = selection) => {
    if (blocked || submitting || hasUploadingAttachments || tooManySources || projectConflict || (going && projects.length)) return false;
    const outgoingAttachments = !going && !action && readyAttachments.length ? readyAttachments : undefined;
    const effectiveText = text.trim() ? text : (outgoingAttachments ? t("copilot.attachments.defaultPrompt") : "");
    if (!effectiveText.trim()) return false;
    atEnd.current = true;
    if (!going && limited) {
      if (!turnSources.ready || action || sourceConflict) return false;
      setSubmitting(true);
      void say(effectiveText, input, undefined, undefined, { sourceSelection: sources }).then(accepted => {
        if (accepted) resetComposer("");
      }).finally(() => { setSubmitting(false); requestAnimationFrame(prompt.focus); });
      return true;
    }
    // Sending settles a proposal: what stands in the composer goes, and the words as said are let go.
    settleVoice();
    prompt.reset("");
    setDictated(false);
    clearAttachments();
    if (!action && !going && driveSelection) {
      void say(effectiveText, input, "referenceDocuments", active.generation, outgoingAttachments ? { attachments: outgoingAttachments } : undefined);
    } else if (!action && !going && currentDoc && documents.length) {
      void say(effectiveText, input, "referenceDocuments", active.generation, { documents, ...(outgoingAttachments ? { attachments: outgoingAttachments } : {}) });
      setSources(undefined);
    } else {
      void say(effectiveText, input, action, action ? active.generation : undefined, outgoingAttachments ? { attachments: outgoingAttachments } : undefined);
    }
    requestAnimationFrame(prompt.focus);
    return true;
  };
  const send = (text = prompt.serialize(), input: PromptInput = dictated ? "voice" : "text", action?: SurfaceAction) => {
    // The voice input keeps its last word, "Transcript ready to review", until it is used again. Once the composer
    // has sent that text the word is no longer true, and the component has no way to be told: it starts afresh.
    if (deliver(text, input, action)) setSends((count) => count + 1);
  };
  function edited(text: string) {
    // The person's own edit stands: an answer of the tidying model that is still on its way is not put over it.
    if (tidying) { settled.current += 1; setTidying(false); }
    if (!text.trim()) { setDictated(false); setProposal(undefined); }
  }
  /** Goes back to the words as they were said. Nothing is sent: the person sends them, or edits them first. */
  const undoTidy = () => {
    if (!proposal) return;
    prompt.update(proposal.spoken);
    setProposal(undefined);
    prompt.focus();
  };
  /**
   * What the voice input hands back: the composer's whole text, to send now or to keep for review. Where the
   * organization tidies this voice input, the words said, and only they, go to the tidying model first. Its answer
   * is a proposal: it waits in the composer, with the words as said beside it, until the person sends or undoes it,
   * whatever the ending. When it changes nothing, or cannot be had, the words go as they would without tidying.
   */
  const heard = (text: string, ending: VoiceEnding, cursor: number, said: VoiceHeard) => {
    const land = () => {
      if (ending === "send") {
        const spoken = prompt.serialized(text);
        // Dictation can move a chip before React receives the new draft.
        if (refs.length === spoken.refs.length) {
          const sources = refs.length ? [...turnSources.selected, ...selections(spoken.refs, spoken.text)] : selection;
          return void deliver(spoken.text, "voice", undefined, sources);
        }
      }
      prompt.update(text, cursor);
      setDictated(true);
    };
    settled.current += 1;
    setProposal(undefined);
    if (!said?.tidy || !said.said || blocked) { setTidying(false); return land(); }
    const mine = settled.current;
    // The words as said are in the composer while the model works. Ended with Send, the voice input's own last
    // word, "Sent", would not be true of them, so it starts afresh; ended with Stop, at its limit or by a failure,
    // its word is why the words are there to review, and stays.
    prompt.update(text, cursor);
    setDictated(true);
    setTidying(true);
    if (ending === "send") setSends((count) => count + 1);
    void callCapability<VoiceTidied>(VOICE_TIDY, { use: COPILOT_VOICE_USE, text: said.said, ...(said.language ? { language: said.language } : {}) })
      .then((tidied) => proposalFor(text, said, tidied), () => undefined)
      .then((made) => {
        if (mine !== settled.current) return;
        setTidying(false);
        if (!made) return land();
        prompt.update(made.tidied);
        setProposal(made);
        prompt.focus();
      });
  };
  const mention = useSkillMention(prompt, offerSources && !sourceConflict && !picking ? {
    projectScope: hasConnection ? undefined : scope, onlySources: limited && !projects.length,
    options: (turnSources.catalog?.entries ?? []).filter(option =>
      (!projects.length || option.selection.kind !== "connection") && selection.length < CONTEXT_MAX_RESOURCES &&
      !turnSources.chosen.has(sourceKey(option.selection)) && turnSources.canAdd(option)),
    add: turnSources.add,
  } : undefined);
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    // The microphone owns Enter while it listens.
    if (event.defaultPrevented || composing(event) || prompt.keys(event) || mention.keys(event)) return;
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); }
  };
  // Names likely to be said, for engines that take hints: what is open (VOI-009).
  const hints = conversation.binding ? [conversation.binding.name.slice(0, VOICE_LIMITS.hintLength)] : (active.resolved?.resources ?? []).flatMap((entry) => entry.name ? [entry.name.slice(0, VOICE_LIMITS.hintLength)] : []).slice(0, VOICE_LIMITS.hints);
  const suggestion = (key: string) => key === "summarizeChat" && page.resolved?.surfaceId === "chat:thread"
    ? t("copilot.suggest.summarizeThread") : t(`copilot.suggest.${key}`);
  // Summaries open their own history, while a reply draft writes to the current one.
  const chatShortcuts = page.resolved?.moduleId === "chat" ? suggestionsFor(page.resolved).filter(key =>
    surfaceAction(key)?.field === "chatAction" && (key !== "draftChatReply" || active.resolved)) : [];
  const suggestions = setupStore ? ["setupSite", "setupGroups", "setupPolicy"] : chatShortcuts.length ? chatShortcuts : suggestionsFor(active.resolved);
  const first = who?.principal?.user.name.split(" ")[0];
  const voiceSelection: RunSourceSelection[] = going ? [] : selection.map(item =>
    item.kind === "project" ? { kind: "project", projectId: item.projectId, linkedSince: item.linkedSince } : item);
  const privateRecorder = privateThread && !submitting && (going || turnSources.ready)
    ? privateThread.recorder(voiceSelection, () => setSelected(previous => previous.filter(item => !voiceSelection.includes(item)))) : null;
  // Mount the Level 3 inline feedback request bar ONLY on the single latest completed turn or
  // proactive notice in the thread to avoid N+1 prompt lookups and wasted daily quota.
  let latestFeedbackTarget: { kind: "turn" | "notice"; id: string; at: number } | undefined;
  for (const turn of conversation.turns) {
    const working = turn.run.state === "running" || turn.run.state === "waiting";
    const dismissed = turn.proofreading === "dismissed" || turn.summaryDiscarded;
    if (!working && !dismissed && turn.run.answer.trim()) {
      if (!latestFeedbackTarget || turn.run.startedAt >= latestFeedbackTarget.at) {
        latestFeedbackTarget = { kind: "turn", id: turn.run.id, at: turn.run.startedAt };
      }
    }
  }
  if (privateThread) {
    for (const notice of privateThread.notices) {
      if (!latestFeedbackTarget || notice.at >= latestFeedbackTarget.at) {
        latestFeedbackTarget = { kind: "notice", id: notice.id, at: notice.at };
      }
    }
  }
  const turnEntry = (turn: Turn) => <TurnView
    key={turn.run.id}
    turn={turn}
    store={store}
    sourceLabels={turnSources.available}
    target={Boolean(turn.run.target && !open.has(turn.run.target.resource.id))}
    showFeedbackRequest={latestFeedbackTarget?.kind === "turn" && latestFeedbackTarget.id === turn.run.id}
  />;
  const entries = conversation.turns.map(turn => ({ at: turn.run.startedAt, node: turnEntry(turn) }));
  if (privateThread) {
    for (const notice of privateThread.notices) entries.push({ at: notice.at, node: <article key={`notice-${notice.id}`} className="cp-agent-notice" aria-label={t("copilot.private.notice")}>
      <NoticeCard notice={notice} refresh={privateThread.refresh}/>
      <AiFeedbackControls
        outputId={notice.id}
        outputKind={notice.minutes || notice.meetingRecap ? "meeting_minutes" : "proactive_message"}
      />
      {latestFeedbackTarget?.kind === "notice" && latestFeedbackTarget.id === notice.id && <AiFeedbackRequestBar
        outputId={notice.id}
        outputKind={notice.minutes || notice.meetingRecap ? "meeting_minutes" : "proactive_message"}
        featureId={notice.minutes || notice.meetingRecap ? "minutes" : "copilot"}
      />}
    </article> });
    entries.sort((left, right) => left.at - right.at);
  }
  if (planning) return <div className={`cp-conversation ${wide ? "cp-wide" : ""}`}>{"pdf" in planning
    ? <DrivePdfPanel file={planning.pdf} initialMode={planning.form === "drivePdfSpoken" ? "spoken" : "ask"}
        askReason={drivePdfAskReason} spokenReason={drivePdfSpokenReason} onClose={() => setPlanning(undefined)}/>
    : "target" in planning
      ? <DriveOrganizePanel target={planning.target} unavailableReason={driveOrganizeReason} onClose={() => setPlanning(undefined)}/>
    : "sheet" in planning
    ? planning.form === "sheetAiCell"
      ? <SheetAiCell sheet={planning.sheet} onClose={() => setPlanning(undefined)}/>
      : planning.form === "sheetGenerate"
        ? <SheetGenerate sheet={planning.sheet} onClose={() => setPlanning(undefined)}/>
        : planning.form === "sheetRevise"
          ? <SheetRevise sheet={planning.sheet} onClose={() => setPlanning(undefined)}/>
          : <SheetCanvas sheet={planning.sheet} onClose={() => setPlanning(undefined)}/>
    : "doc" in planning
      ? planning.form === "doc"
        ? <DocDraft doc={planning.doc} onClose={() => setPlanning(undefined)}/>
        : planning.form === "proofread"
          ? <DocProofread doc={planning.doc} onClose={() => setPlanning(undefined)}/>
          : planning.form === "condense"
            ? <DocCondense doc={planning.doc} onClose={() => setPlanning(undefined)}/>
            : planning.form === "speak"
              ? <SpokenDoc doc={planning.doc} onClose={() => setPlanning(undefined)}/>
              : planning.form === "docIsolate"
                ? <ImageIsolate target={{ kind: "doc", doc: planning.doc }} onClose={() => setPlanning(undefined)}/>
                : <IllustrationDraft target={{ kind: "doc", doc: planning.doc }} onClose={() => setPlanning(undefined)}/>
      : planning.form === "slideIsolate"
        ? <ImageIsolate target={{ kind: "slide", deck: planning.deck }} onClose={() => setPlanning(undefined)}/>
        : planning.form === "slideImage"
          ? <IllustrationDraft target={{ kind: "slide", deck: planning.deck }} onClose={() => setPlanning(undefined)}/>
          : planning.form === "deck"
            ? <PresentationPlan deck={planning.deck} onClose={() => setPlanning(undefined)}/>
            : planning.form === "narrate"
              ? <SlideNarration deck={planning.deck} onClose={() => setPlanning(undefined)}/>
              : <SlideDraft deck={planning.deck} onClose={() => setPlanning(undefined)}/>}</div>;
  if (conversation.opening) return <LoadingBar label={t("copilot.loading")}/>;
  // Keep actions above the field. Read-only context shares the notice below it.
  const searchOnly = limited && !going;
  const removeSources = searchOnly ? t("copilot.source.removeSources") : undefined;
  const showPage = !privateThread && !searchOnly;
  const source = showPage ? conversation.binding ?? (active.resolved && pinPage(active.resolved)) : undefined;
  const files = showPage && !source && active.resolved && hasDriveDocuments(active.resolved) ? active.resolved.resources : undefined;
  return <div
    className={`cp-conversation ${wide ? "cp-wide" : ""}`}
    onDragEnter={handleDragEnter}
    onDragOver={handleDragOver}
    onDragLeave={handleDragLeave}
    onDrop={handleDrop}
  >
    {dragActive && canAttach && <div className="cp-drop-overlay" aria-hidden="true">
      <div className="cp-drop-card">
        <CloudUpload size={24} aria-hidden/>
        <strong>{t("copilot.attachments.dropTitle")}</strong>
        <span>{t("copilot.attachments.dropHint")}</span>
      </div>
    </div>}
    <div className="cp-scroll" onScroll={event => { const view = event.currentTarget; atEnd.current = view.scrollHeight - view.scrollTop - view.clientHeight < 40; }}>
      {!entries.length && !conversation.pending && <div className="cp-empty">
        {!setupStore && !privateThread && <AgentIntro/>}
        {!setupStore && privateThread && <div className="cp-agent-welcome-mark"><AgentMark store={store} size={56}/></div>}
        {!setupStore && <h2 className="cp-greeting">{first ? t("copilot.greeting", { name: first }) : t("copilot.greetingNoName")}</h2>}
        <p className="cp-help">{t(setupStore ? "copilot.setup.help.intro" : "copilot.howCanIHelp")}</p>
        {inSlides && (generation !== null || slideNarration !== null || slideImageOffered !== null) && <div className="cp-suggestions">
          {generation !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(generationReason) || !deck}
              onClick={() => deck && setPlanning({ form: "deck", deck: { workspace: deck.workspace, id: deck.id } })}>{t("copilot.deck.start")}</button>
            <button type="button" className="cp-chip" disabled={Boolean(generationReason) || !deck}
              onClick={() => deck && setPlanning({ form: "slide", deck: { workspace: deck.workspace, id: deck.id } })}>{t("copilot.slideDraft.start")}</button>
            {generationReason && <p className="cp-plan-note">{generationReason}</p>}
          </>}
          {slideNarration !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(slideNarrationReason) || !deck}
              onClick={() => deck && setPlanning({ form: "narrate", deck: { workspace: deck.workspace, id: deck.id } })}>{t("copilot.slideNarration.start")}</button>
            {slideNarrationReason && slideNarrationReason !== generationReason && <p className="cp-plan-note">{slideNarrationReason}</p>}
          </>}
          {slideImageOffered !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(slideImageReason) || !deck}
              onClick={() => deck && setPlanning({ form: "slideImage", deck: { workspace: deck.workspace, id: deck.id } })}>{t("copilot.illustration.slide.start")}</button>
            {slideImageReason && slideImageReason !== generationReason && slideImageReason !== slideNarrationReason && <p className="cp-plan-note">{slideImageReason}</p>}
          </>}
          {imageIsolateOffered !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(slideIsolateReason) || !deck}
              onClick={() => deck && setPlanning({ form: "slideIsolate", deck: { workspace: deck.workspace, id: deck.id } })}>{t("copilot.imageIsolate.start")}</button>
            {slideIsolateReason && slideIsolateReason !== generationReason && slideIsolateReason !== slideNarrationReason && slideIsolateReason !== slideImageReason && <p className="cp-plan-note">{slideIsolateReason}</p>}
          </>}
        </div>}
        {inDocs && (docGeneration !== null || spokenDoc !== null || docImageOffered !== null || imageIsolateOffered !== null) && <div className="cp-suggestions">
          {docGeneration !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(docGenerationReason) || !openDoc}
              onClick={() => openDoc && setPlanning({ form: "doc", doc: { workspace: openDoc.workspace, id: openDoc.id } })}>{t("copilot.docDraft.start")}</button>
            <button type="button" className="cp-chip" disabled={Boolean(docGenerationReason) || !openDoc}
              onClick={() => openDoc && setPlanning({ form: "proofread", doc: { workspace: openDoc.workspace, id: openDoc.id } })}>{t("copilot.docProofread.start")}</button>
            <button type="button" className="cp-chip" disabled={Boolean(docGenerationReason) || !openDoc}
              onClick={() => openDoc && setPlanning({ form: "condense", doc: { workspace: openDoc.workspace, id: openDoc.id } })}>{t("copilot.docCondense.start")}</button>
            {docGenerationReason && <p className="cp-plan-note">{docGenerationReason}</p>}
          </>}
          {spokenDoc !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(spokenDocReason) || !openDoc}
              onClick={() => openDoc && setPlanning({ form: "speak", doc: { workspace: openDoc.workspace, id: openDoc.id } })}>{t("copilot.spokenDoc.start")}</button>
            {spokenDocReason && spokenDocReason !== docGenerationReason && <p className="cp-plan-note">{spokenDocReason}</p>}
          </>}
          {docImageOffered !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(docImageReason) || !openDoc}
              onClick={() => openDoc && setPlanning({ form: "docImage", doc: { workspace: openDoc.workspace, id: openDoc.id } })}>{t("copilot.illustration.doc.start")}</button>
            {docImageReason && docImageReason !== docGenerationReason && docImageReason !== spokenDocReason && <p className="cp-plan-note">{docImageReason}</p>}
          </>}
          {imageIsolateOffered !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(docIsolateReason) || !openDoc}
              onClick={() => openDoc && setPlanning({ form: "docIsolate", doc: { workspace: openDoc.workspace, id: openDoc.id } })}>{t("copilot.imageIsolate.start")}</button>
            {docIsolateReason && docIsolateReason !== docGenerationReason && docIsolateReason !== spokenDocReason && docIsolateReason !== docImageReason && <p className="cp-plan-note">{docIsolateReason}</p>}
          </>}
        </div>}
        {inSheets && sheetAiOffered !== null && <div className="cp-suggestions" aria-label={t("copilot.sheetAi.panel")}>
          <button type="button" className="cp-chip" disabled={Boolean(sheetAiReason) || !currentSheet}
            onClick={() => currentSheet && setPlanning({ form: "sheetGenerate", sheet: currentSheet })}>{t("copilot.sheetAi.generate.start")}</button>
          <button type="button" className="cp-chip" disabled={Boolean(sheetAiReason) || !currentSheet}
            onClick={() => currentSheet && setPlanning({ form: "sheetRevise", sheet: currentSheet })}>{t("copilot.sheetAi.revise.start")}</button>
          <button type="button" className="cp-chip" disabled={Boolean(sheetAiReason) || !currentSheet}
            onClick={() => currentSheet && setPlanning({ form: "sheetAiCell", sheet: currentSheet })}>{t("copilot.sheetAi.cell.start")}</button>
          <button type="button" className="cp-chip" disabled={Boolean(sheetAiReason) || !currentSheet}
            onClick={() => currentSheet && setPlanning({ form: "sheetCanvas", sheet: currentSheet })}>{t("copilot.sheetAi.canvas.start")}</button>
          {sheetAiReason && <p className="cp-plan-note">{sheetAiReason}</p>}
        </div>}
        {inDrive && (selectedPdf || driveOrganizeOffered !== null) && <div className="cp-suggestions" aria-label={t("copilot.driveAi.panel")}>
          {selectedPdf && drivePdfAskOffered !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(drivePdfAskReason)}
              onClick={() => setPlanning({ form: "drivePdfAsk", pdf: selectedPdf })}>{t("copilot.drivePdf.askStart")}</button>
            {drivePdfAskReason && <p className="cp-plan-note">{drivePdfAskReason}</p>}
          </>}
          {selectedPdf && drivePdfSpokenOffered !== null && <>
            <button type="button" className="cp-chip" disabled={Boolean(drivePdfSpokenReason)}
              onClick={() => setPlanning({ form: "drivePdfSpoken", pdf: selectedPdf })}>{t("copilot.drivePdf.spokenStart")}</button>
            {drivePdfSpokenReason && drivePdfSpokenReason !== drivePdfAskReason && <p className="cp-plan-note">{drivePdfSpokenReason}</p>}
          </>}
          {driveOrganizeTarget && driveOrganizeOffered !== null && !driveSelection && <>
            <button type="button" className="cp-chip" disabled={Boolean(driveOrganizeReason)}
              onClick={() => setPlanning({ form: "driveOrganize", target: driveOrganizeTarget })}>{t("copilot.driveOrganize.start")}</button>
            {driveOrganizeReason && driveOrganizeReason !== drivePdfAskReason && <p className="cp-plan-note">{driveOrganizeReason}</p>}
          </>}
        </div>}
        {!blocked && !limited && <div className="cp-suggestions" role={setupStore ? "group" : "list"}>
          {suggestions.map((key) => <button key={key} type="button" role={setupStore ? undefined : "listitem"} className="cp-chip" onClick={() => send(suggestion(key), "text", surfaceAction(key)?.action)}>
            {suggestion(key)}</button>)}
        </div>}
        {!blocked && !limited && !setupStore && starterSkills.length > 0 && <div className="cp-skill-starters" role="group" aria-label={t("copilot.skills.starterLabel")}>
          <span className="cp-skill-starters-label">{t("copilot.skills.starterLabel")}</span>
          <div className="cp-skill-starters-row">
            {starterSkills.map((skill) => <button
              key={skill.id}
              type="button"
              className="cp-chip cp-chip-skill"
              title={skill.description}
              onClick={() => {
                const start = field.current?.selectionStart ?? draft.length;
                const prefix = start && !/\s/.test(draft[start - 1]) ? " " : "";
                prompt.replace(start, field.current?.selectionEnd ?? start, prefix + `@${skill.name} `, { kind: "skill" });
              }}
            >
              <SkillIcon size={14}/>
              <span>{skill.name}</span>
            </button>)}
          </div>
        </div>}
      </div>}
      <InsertReply.Provider value={blocked || submitting ? undefined : reply => {
        prompt.replace(draft.length, draft.length, draft ? "\n" + reply : reply);
      }}>
        {entries.map(entry => entry.node)}
      </InsertReply.Provider>
      {conversation.pending && <article className="cp-turn" aria-busy="true">
        <TurnAttachments attachments={conversation.pending.attachments}/>
        <p className="cp-prompt">{conversation.pending.prompt}</p>
        <p className="cp-thinking" role="status"><ProgressActivity size={18} className="cp-spin"/>{t("copilot.thinking")}</p>
      </article>}
      {conversation.turns.length > 0 && !blocked && !going && !setupStore && inlineDocument(active.resolved) && active.resolved?.resources[0]?.may.edit && <div className="cp-suggestions">
        <button type="button" className="cp-chip" onClick={() => {
          if (last?.run.id) void recordImplicitFeedbackSignal(last.run.id, "regenerated", "copilot_answer");
          send(t("copilot.suggest.inlineDocumentSummary"), "text", "inlineDocumentSummary");
        }}>{t("copilot.doc.refreshSummary")}</button>
      </div>}
      {conversation.turns.length > 0 && !blocked && !going && !setupStore && chatShortcuts.length > 0 && <div className="cp-suggestions">
        {chatShortcuts.map(key => <button key={key} type="button" className="cp-chip" onClick={() => send(suggestion(key), "text", surfaceAction(key)?.action)}>{suggestion(key)}</button>)}
      </div>}
      <div ref={end}/>
    </div>
    {available && <p className="cp-unavailable" role="alert" data-off={setupNeeded || undefined}>
      <strong>{t("copilot.unavailable")}</strong> {available.reason}
    </p>}
    {conversation.error && <p className="cp-error" role="alert">{conversation.error}
      <button type="button" aria-label={t("copilot.dismiss")} title={t("copilot.dismiss")} onClick={dismissError}><X size={18}/></button></p>}
    {attachmentNotice && <p className="cp-error" role="status">{attachmentNotice}
      <button type="button" aria-label={t("copilot.dismiss")} title={t("copilot.dismiss")} onClick={() => setAttachmentNotice(undefined)}><X size={18}/></button></p>}
    {tidying && <p className="cp-tidy" role="status">{t("copilot.tidy.working")}</p>}
    {proposal && <div className="cp-tidy" role="group" aria-label={t("copilot.tidy.title")}>
      <p className="cp-tidy-said" role="status">{t("copilot.tidy.proposal")} <q>{proposal.said}</q></p>
      <button type="button" className="cp-tidy-undo" onClick={undoTidy}>{t("copilot.tidy.undo")}</button>
    </div>}
    {mailbox && !blocked && !going && <MailboxQuestion key={mailbox} mailbox={mailbox}/>}
    {currentDoc && !blocked && !going && <DocumentSources key={currentDoc} current={currentDoc} selected={documents}
      onChange={ids => setSources({ generation: active.generation, ids })}/>}
    {offerSources && picking && <SourcePicker sources={turnSources} returnHash={privateThread ? location.hash : "#/copilot"} close={() => { setPicking(false); requestAnimationFrame(prompt.focus); }} beforeAuthorize={beforeAuthorize}/>}
    {offerSources && turnSources.catalog && !turnSources.ready && <p role="status" className="cp-source-status">{t("copilot.source.reselect")}</p>}
    {/* The workspace's one picker (OD3): files Copilot may read, not protected ones, up to the turn's limit. */}
    {drivePickerOpen && <FilePicker
      title={t("copilot.attachments.drivePickerTitle")}
      action={t("copilot.attachments.add")}
      multiple
      limit={MAX_COPILOT_ATTACHMENTS}
      already={[...existingAttachmentIds]}
      uploadFolder={uploadFolder}
      onPick={({ files }) => { addDriveFiles(files); setDrivePickerOpen(false); requestAnimationFrame(prompt.focus); }}
      onClose={() => { setDrivePickerOpen(false); requestAnimationFrame(prompt.focus); }}
    />}
    {/* Typing or speaking into the composer ends an answer that is being read aloud. */}
    <div className="cp-dock">
      {tooManySources && <div className="cp-source-status" role="alert">{t("copilot.project.limit", { count: CONTEXT_MAX_RESOURCES })}</div>}
      {projectConflict && !unavailableProject && <div className="cp-source-status" role="alert">{t("copilot.project.conflict")}</div>}
      {!refs.length && inherited.length > 0 && <div className="cp-project-scope">
        <span role="status">{unavailableProject ? t("copilot.project.pickAgain") : t("copilot.project.inherit", { projects: inherited.map(p => {
          const source = previousRun?.sourceCitations?.find(c => c.kind === "project" && c.projectId === p.projectId);
          return source?.kind === "project" ? "@" + source.title : t("copilot.project.unavailable");
        }).join(" · ") })}</span>
        <button type="button" className="cp-link" onClick={() => {
          store.exitedProject.current = previousRun?.id;
          setExitAfter(previousRun?.id);
        }}>{t("copilot.project.exit")}</button>
      </div>}
      {!limited && ((previousRun && exitAfter === previousRun.id)) &&
        <div className="cp-project-scope" role="status">{t("copilot.project.workspace")}</div>}
      {source && <SourceBar active={active} source={source} binding={conversation.binding} disabled={blocked || Boolean(going) || submitting} store={store}/>}
      {files && <details className="cp-context cp-source-list">
        <summary>{t("copilot.sight.driveDocuments", { count: files.length })}</summary>
        <ul>{files.map(({ ref, name }) => <li key={ref.id}>{name ?? ref.id}</li>)}</ul>
      </details>}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="cp-sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          if (event.target.files?.length) void uploadLocalFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <form className="cp-composer" onKeyDownCapture={stopReading} onPointerDownCapture={stopReading} onSubmit={(event) => { event.preventDefault(); send(); }}>
        {!picking && !plusOpen && <SkillMenu mention={mention}/>}
        {offerSources && <SelectedSources sources={turnSources} disabled={submitting}/>}
        <PendingAttachmentTray items={attachments} onRemove={removeAttachment} disabled={submitting}/>
        <PromptField draft={prompt} label={promptLabel} disabled={unavailable || submitting}
          controls={mention.options.length || mention.status || mention.loading ? mention.id : undefined} selected={mention.options.length ? `${mention.id}-${mention.active}` : undefined}
          onKeyDown={keys} onPaste={handlePaste} onBlur={mention.close}/>
        <div className="cp-composer-bar">
          <div className="cp-composer-start cp-menu-wrap" ref={plusRef}>
            <button
              type="button"
              className="cp-plus-trigger"
              disabled={blocked || submitting}
              aria-label={t("copilot.composer.add")}
              title={t("copilot.composer.add")}
              aria-haspopup="menu"
              aria-expanded={plusOpen}
              onClick={() => setPlusOpen(open => !open)}
            >
              <Plus size={24} aria-hidden/>
            </button>
            {plusOpen && <ComposerMenu prompt={prompt} sources={turnSources} offerSources={offerSources}
              projectScope={offerSources && !sourceConflict && !hasConnection ? scope : undefined}
              selectedProjects={projects.flatMap(item => item.kind === "project" ? [item.projectId] : [])}
              sourceConflict={sourceConflict} canAttach={canAttach} removeSources={removeSources}
              close={() => setPlusOpen(false)} upload={() => fileInputRef.current?.click()}
              drive={() => setDrivePickerOpen(true)} manage={() => setPicking(true)}/>}
          </div>
          {!blocked && (privateThread ? privateRecorder : <Suspense fallback={null}>
            <VoiceInput key={sends} use={COPILOT_VOICE_USE} editor={field} richEditor={prompt.editor} onText={heard} showSettings={false} {...(hints.length ? { hints } : {})}/>
          </Suspense>)}
          {going && !draft.trim()
            ? <button type="button" className="cp-round cp-stop" aria-label={t("copilot.stop")} title={t("copilot.stop")} onClick={() => void stop()}><StopCircle size={20} aria-hidden/></button>
            : <button type="submit" className="cp-round cp-send" aria-label={t("copilot.send")} title={t("copilot.send")} disabled={!canSubmit}><ArrowUp size={18} aria-hidden/></button>}
        </div>
      </form>
      <div className="cp-notice">
        {searchOnly && !projects.length ? <p className="cp-context" role="status" data-sight="content">{t(tokens.length ? "copilot.source.skipSkills" : "copilot.source.only")}</p> : <>
          {showPage && !source && !files && <ContextChip {...active}/>}
          <p>{t("copilot.notice")}</p>
        </>}
      </div>
    </div>
  </div>;
}
