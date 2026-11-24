import { lazy, Suspense, useEffect, useRef, useState, type KeyboardEvent } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { describeSurface, surfaceGeneration, watchSurface } from "@open-workspace/client-core/surface";
import { Build, CircleAlert, CircleCheck, Clock3, Mic, ProgressActivity, Send, StopCircle, TriangleAlert, X } from "@open-workspace/client-core/ui/icons";
import { routes } from "@open-workspace/core/api";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { VOICE_LIMITS, type VoiceEnding } from "@open-workspace/core/voice";
import { COPILOT_VOICE_USE, type PromptInput, type ResolvedContext, type RunStep } from "@open-workspace/copilot-contracts";
import { answer, captureContext, dismissError, running, say, stop, useConversation, type Turn } from "./store";

/*
 * The conversation, as Gemini's side panel shows it (docs/ui/copilot.md): what Copilot sees of the open app, a greeting
 * with suggestions before the first question, then each turn with the person's words, the calls Copilot made as they
 * happen and its answer as it is written, a question when a call needs the person's yes, and the composer at the
 * bottom with the stop button while it works. The panel and the page both draw it.
 *
 * The composer holds the workspace's shared voice input (V2; docs/design/voice-input.md, section 7). It hands back the
 * composer's whole text with what was said put in at the cursor: sent, it goes the way a typed prompt goes at that
 * moment, a new turn or a word to the turn that is going; kept for review, it is the draft, and nothing is sent.
 */

/** The shared voice input, a chunk of its own that is fetched when a composer is shown (VOI-053). */
const VoiceInput = lazy(() => import("@open-workspace/client-core/voice"));

/** A capability's id, as the catalog names it. */
const capability = (id: string) => id;

/** Whether Copilot can answer here, and why not: no model chosen, the service off (AI-03, EXT-11). */
function useAvailability() {
  const [reason, setReason] = useState<string | null>();
  useEffect(() => {
    let live = true;
    void fetch(routes.capabilities, { cache: "no-store" }).then((response) => response.ok ? response.json() as Promise<CatalogEntry[]> : [])
      .then((catalog) => {
        const entry = catalog.find((each) => each.id === capability("copilot.run.start"));
        if (live) setReason(!entry ? "" : entry.availability.state === "ready" ? null : entry.availability.reason ?? "");
      }, () => { if (live) setReason(""); });
    return () => { live = false; };
  }, []);
  return reason;
}

/** What Copilot sees of the open app, checked by the server, and the selection as it is now. */
function useActiveContext() {
  const [generation, setGeneration] = useState(surfaceGeneration);
  const [resolved, setResolved] = useState<ResolvedContext | null>();
  const [selection, setSelection] = useState<string>();
  useEffect(() => watchSurface(() => setGeneration(surfaceGeneration())), []);
  useEffect(() => {
    let live = true;
    void captureContext().then((context) => callCapability<ResolvedContext>("copilot.context.resolve", { context }))
      .then((answer) => { if (live) setResolved(answer); }, () => { if (live) setResolved(null); });
    return () => { live = false; };
  }, [generation]);
  // The selection moves without the surface changing: it is read again now and then while the panel is open.
  useEffect(() => {
    const read = () => setSelection((describeSurface().selection as { range?: string } | undefined)?.range);
    read();
    const timer = window.setInterval(read, 1000);
    return () => window.clearInterval(timer);
  }, [generation]);
  return { resolved, selection };
}

function ContextChip({ resolved, selection }: ReturnType<typeof useActiveContext>) {
  const t = useT();
  if (resolved === undefined) return null;
  const main = resolved?.resources[0];
  const name = main?.name ?? main?.ref.id ?? "";
  const text = !resolved ? t("copilot.sight.none")
    : resolved.sight === "content" ? (selection ? t("copilot.sight.selection", { name, range: selection }) : t("copilot.sight.content", { name }))
      : resolved.sight === "file" ? t("copilot.sight.file", { name }) : t("copilot.sight.page");
  return <p className={`cp-context cp-context-${resolved?.sight ?? "none"}`} role="status" data-sight={resolved?.sight ?? "none"}>{text}</p>;
}

const outcomeIcon = (outcome: RunStep["outcome"]) => outcome === "done" ? <CircleCheck size={18}/>
  : outcome === "running" ? <ProgressActivity size={18} className="cp-spin"/>
    : outcome === "waiting" ? <Clock3 size={18}/>
      : outcome === "conflict" ? <TriangleAlert size={18}/> : <CircleAlert size={18}/>;

function Step({ step }: { step: RunStep }) {
  const t = useT();
  return <li className={`cp-step cp-step-${step.outcome}`} data-capability={step.capability}>
    <Build size={18} className="cp-step-tool"/>
    <span className="cp-step-title"><span>{step.title}</span><code>{step.capability}</code>
      {step.reason && step.outcome !== "done" && <span className="cp-step-reason">{step.reason}</span>}</span>
    <span className="cp-step-outcome">{outcomeIcon(step.outcome)}{t(`copilot.step.${step.outcome}`)}</span>
  </li>;
}

function TurnView({ turn, target }: { turn: Turn; target: boolean }) {
  const t = useT();
  const { run } = turn;
  const working = run.state === "running" || run.state === "waiting";
  return <article className="cp-turn" data-run={run.id} data-state={run.state}>
    <p className="cp-prompt" data-input={run.input ?? "text"}>
      {run.input === "voice" && <span className="cp-spoken" role="img" aria-label={t("copilot.spoken")} title={t("copilot.spoken")}><Mic size={16} aria-hidden="true"/></span>}
      {run.prompt}
    </p>
    {working && target && run.target?.name && <p className="cp-target" role="status">{t("copilot.workingOn", { name: run.target.name })}</p>}
    <div className="cp-answer">
      {turn.parts.map((part, index) => part.kind === "step"
        ? <ul key={part.step.call} className="cp-steps" aria-label={t("copilot.steps")}><Step step={part.step}/></ul>
        : <div key={part.message + index} className="cp-text"><Markdown remarkPlugins={[remarkGfm]}>{part.text}</Markdown></div>)}
      {working && !turn.parts.length && <p className="cp-thinking" role="status"><ProgressActivity size={18} className="cp-spin"/>{t("copilot.thinking")}</p>}
    </div>
    {turn.ask && <div className="cp-ask" role="alertdialog" aria-label={t("copilot.ask.title")}>
      <p className="cp-ask-title">{t("copilot.ask.title")}</p>
      <p className="cp-ask-what"><code>{turn.ask.capability}</code></p>
      <p className="cp-ask-effect">{t(turn.ask.effect === "destructive" ? "copilot.ask.destructive" : "copilot.ask.external")}</p>
      <div className="cp-ask-actions">
        <button type="button" className="secondary" onClick={() => void answer(turn, false)}>{t("copilot.ask.deny")}</button>
        <button type="button" className="primary" onClick={() => void answer(turn, true)}>{t("copilot.ask.allow")}</button>
      </div>
    </div>}
    {run.state === "failed" && <p className="cp-failed" role="alert"><strong>{t("copilot.failed")}</strong> {run.error}</p>}
    {run.state === "done" && run.error && <p className="cp-note" role="note">{run.error}</p>}
    {run.state === "cancelled" && <p className="cp-note" role="note">{t("copilot.cancelled")}</p>}
  </article>;
}

/** What to ask first, by what is open. */
function suggestionsFor(resolved: ResolvedContext | null | undefined) {
  if (resolved?.sight === "content" && resolved.providerId.endsWith(".sheet")) return ["summarizeSheet", "totalRow", "explainSelection"];
  if (resolved?.sight === "content" || resolved?.sight === "file") return ["summarizeFile", "whatCanYouDo"];
  return ["whatCanYouDo", "recentFiles", "newSheet"];
}

export function Conversation({ wide = false }: { wide?: boolean }) {
  const t = useT();
  const who = useSession();
  const conversation = useConversation();
  const available = useAvailability();
  const active = useActiveContext();
  const [draft, setDraft] = useState("");
  // Whether the draft holds words the person said and kept to review: sent after editing, it is still a spoken prompt.
  const [dictated, setDictated] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const going = running(conversation);
  const last = conversation.turns.at(-1);
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [last?.parts.length, last?.run.answer.length, last?.ask, conversation.turns.length]);
  const open = new Set(active.resolved?.resources.map((entry) => entry.ref.id) ?? []);
  const blocked = typeof available === "string";
  // How often the composer itself sent: the voice input is made anew then, see below.
  const [sends, setSends] = useState(0);
  const deliver = (text: string, input: PromptInput) => {
    if (!text.trim() || blocked) return false;
    setDraft("");
    setDictated(false);
    void say(text, input);
    field.current?.focus();
    return true;
  };
  const send = (text = draft, input: PromptInput = dictated ? "voice" : "text") => {
    // The voice input keeps its last word, "Transcript ready to review", until it is used again. Once the composer
    // has sent that text the word is no longer true, and the component has no way to be told: it starts afresh.
    if (deliver(text, input)) setSends((count) => count + 1);
  };
  const write = (text: string) => {
    setDraft(text);
    if (!text.trim()) setDictated(false);
  };
  /** What the voice input hands back: the composer's whole text, to send now or to keep for review. */
  const heard = (text: string, ending: VoiceEnding) => {
    if (ending === "send") return void deliver(text, "voice");
    setDraft(text);
    setDictated(true);
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // While the microphone listens, Enter ends the listening and is the voice input's: it has taken the key already.
    if (event.defaultPrevented) return;
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
  };
  // Names likely to be said, for engines that take hints: what is open (VOI-009).
  const hints = (active.resolved?.resources ?? []).flatMap((entry) => entry.name ? [entry.name.slice(0, VOICE_LIMITS.hintLength)] : []).slice(0, VOICE_LIMITS.hints);
  const first = who?.principal?.user.name.split(" ")[0];
  return <div className={`cp-conversation ${wide ? "cp-wide" : ""}`}>
    <ContextChip {...active}/>
    <div className="cp-scroll">
      {!conversation.turns.length && <div className="cp-empty">
        <h2 className="cp-greeting">{first ? t("copilot.greeting", { name: first }) : t("copilot.greetingNoName")}</h2>
        <p className="cp-help">{t("copilot.howCanIHelp")}</p>
        {!blocked && <div className="cp-suggestions" role="list">
          {suggestionsFor(active.resolved).map((key) => <button key={key} type="button" role="listitem" className="cp-chip" onClick={() => send(t(`copilot.suggest.${key}`), "text")}>
            {t(`copilot.suggest.${key}`)}</button>)}
        </div>}
      </div>}
      {conversation.turns.map((turn) => <TurnView key={turn.run.id} turn={turn} target={Boolean(turn.run.target && !open.has(turn.run.target.resource.id))}/>)}
      <div ref={end}/>
    </div>
    {blocked && <p className="cp-unavailable" role="alert"><strong>{t("copilot.unavailable")}</strong> {available}</p>}
    {conversation.error && <p className="cp-error" role="alert">{conversation.error}
      <button type="button" aria-label={t("copilot.dismiss")} title={t("copilot.dismiss")} onClick={dismissError}><X size={18}/></button></p>}
    <form className="cp-composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
      <textarea ref={field} rows={1} value={draft} disabled={blocked} aria-label={t(going ? "copilot.steerPlaceholder" : "copilot.askPlaceholder")}
        placeholder={t(going ? "copilot.steerPlaceholder" : "copilot.askPlaceholder")} onChange={(event) => write(event.target.value)} onKeyDown={keys}/>
      {!blocked && <Suspense fallback={null}><VoiceInput key={sends} use={COPILOT_VOICE_USE} editor={field} onText={heard} {...(hints.length ? { hints } : {})}/></Suspense>}
      {going && !draft.trim()
        ? <button type="button" className="cp-round cp-stop" aria-label={t("copilot.stop")} title={t("copilot.stop")} onClick={() => void stop()}><StopCircle size={24}/></button>
        : <button type="submit" className="cp-round cp-send" aria-label={t("copilot.send")} title={t("copilot.send")} disabled={!draft.trim() || blocked}><Send size={22}/></button>}
    </form>
    <p className="cp-notice">{t("copilot.notice")}</p>
  </div>;
}
