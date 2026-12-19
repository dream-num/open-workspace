import type { PromptToken } from "./project-references";
import { useSyncExternalStore } from "react";
import { currentSession, session as whoIsHere } from "@open-workspace/client-core/account";
import { callCapability, capabilityLabelKey, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { describeSurface, surfaceDraftTarget, surfaceGeneration, type SurfaceDescription } from "@open-workspace/client-core/surface";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { requestOperations } from "@open-workspace/core/request";
import { CONTEXT_PROTOCOL, type ContextEnvelope } from "@open-workspace/core/surface";
import { IDENTITY_CONTEXT, SETUP_CONTEXT, setupContext, runEventsRoute, documentPassage, inlineDocument, slideTextBox, slideTitle, surfaceAction, type SurfaceAction, type DocumentPassage, type PromptInput, type RunAsk, type RunAttachment, type RunSourceSelection, type RunEvent, type RunStep, type RunView, type SessionView } from "@open-workspace/copilot-contracts";
import { capability } from "./availability";
import { answered, recheckSpokenSource, stopReading } from "./speech";
import { historyBinding, matchesPage, rememberPin, summarySession, type Binding } from "./conversation-context";
import { visibleAnswers } from "./visible-answers";

/*
 * The conversation the panel and the page show, kept outside any component so that it lives on while the person moves
 * between pages and closes and opens the panel (COP-01: one service behind every entry). A run is started and answered
 * through Copilot's capabilities, as a program would, and followed through the run's event stream from the last event
 * it had: a page that loses the stream picks it up again, and a page that goes away has not stopped the run (COP-12).
 */

/** What a turn shows, in the order it happened: text as it is written, and each call Copilot made. */
export type Part = { kind: "text"; message: string; text: string } | { kind: "step"; step: RunStep; labelKey?: string };
export interface Turn { box?: ReturnType<typeof slideTextBox>; /** The reworded paragraphs are applied as bullets (BP19). */ bullets?: boolean; summary?: ReturnType<typeof inlineDocument>; summaryDiscarded?: boolean; title?: ReturnType<typeof slideTitle>; passage?: DocumentPassage; proofreading?: "review" | "dismissed"; draftTarget?: symbol; run: RunView; parts: Part[]; ask?: RunAsk; seq: number }
export interface Conversation { session?: string; turns: Turn[]; binding?: Binding; opening?: boolean; error?: string; pending?: { prompt: string; attachments?: RunAttachment[] } }

const ended = (run: RunView) => run.state === "done" || run.state === "failed" || run.state === "cancelled";
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What the person has open now, as the envelope the server checks. */
export async function captureContext(entry?: typeof SETUP_CONTEXT | typeof IDENTITY_CONTEXT, pinned?: SurfaceDescription): Promise<ContextEnvelope> {
  const workspaceId = (await whoIsHere())?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const base = { schemaVersion: CONTEXT_PROTOCOL, contextId: crypto.getRandomValues(new Uint32Array(4)).join("-"), workspaceId, capturedAt: Date.now() } as const;
  if (entry) return { ...base, moduleId: "admin", surfaceId: "#/setup", providerId: entry, resources: [] };
  return { ...base, ...(pinned ?? describeSurface()) };
}

/** A turn as it was kept, for a conversation opened from the history: its calls, then its answer. */
function keptTurn(run: RunView): Turn {
  const parts: Part[] = run.steps.map((step) => ({ kind: "step", step }));
  if (run.answer) parts.push({ kind: "text", message: `${run.id}-answer`, text: run.answer });
  return { run, parts, ...(run.ask ? { ask: run.ask } : {}), seq: 0 };
}

/** Applies one of the run's events to its turn. */
function apply(turn: Turn, event: RunEvent): Turn {
  if (event.seq <= turn.seq) return turn;
  const next: Turn = { ...turn, seq: event.seq, run: { ...turn.run }, parts: [...turn.parts] };
  switch (event.type) {
    case "run.started":
      if (event.attachments?.length) next.run.attachments = event.attachments;
      break;
    case "text.delta": {
      const at = next.parts.findIndex((part) => part.kind === "text" && part.message === event.message);
      if (at < 0) next.parts.push({ kind: "text", message: event.message, text: event.delta });
      else next.parts[at] = { kind: "text", message: event.message, text: (next.parts[at] as { text: string }).text + event.delta };
      next.run.answer = next.parts.filter((part) => part.kind === "text").map((part) => (part as { text: string }).text).join("\n\n");
      break;
    }
    case "text.done": {
      const at = next.parts.findIndex((part) => part.kind === "text" && part.message === event.message);
      if (at < 0) next.parts.push({ kind: "text", message: event.message, text: event.text });
      else next.parts[at] = { kind: "text", message: event.message, text: event.text };
      break;
    }
    case "tool.started":
      next.parts.push({ kind: "step", labelKey: capabilityLabelKey(event.capability, event.input),
        step: { call: event.call, capability: event.capability, effect: event.effect, title: event.title, target: event.target, outcome: "running", at: event.at } });
      break;
    case "tool.ended":
      next.parts = next.parts.map((part) => part.kind === "step" && part.step.call === event.call
        ? { ...part, step: { ...part.step, outcome: event.outcome, endedAt: event.at, ...(event.reason ? { reason: event.reason } : {}),
          ...(event.outputFile && { outputFile: event.outputFile }) } } : part);
      break;
    case "ask":
      next.ask = event.ask;
      next.parts = next.parts.map((part) => part.kind === "step" && part.step.call === event.ask.call ? { ...part, step: { ...part.step, outcome: "waiting" } } : part);
      break;
    case "answered":
      delete next.ask;
      break;
    case "state":
      next.run.state = event.state;
      break;
    case "run.finished":
      next.run.state = event.state;
      if (event.searchSources) next.run.searchSources = true;
      if (event.error) next.run.error = event.error;
      if (event.flowDraft) next.run.flowDraft = event.flowDraft;
      if (event.slideParagraphs && next.run.context) next.run.context = { ...next.run.context, slideParagraphs: event.slideParagraphs };
      if (event.identityProposal && next.run.context) next.run.context = { ...next.run.context, identityProposal: event.identityProposal };
      delete next.ask;
      break;
    default:
      break;
  }
  return next;
}

/** The run still going in this conversation, if one is. */
export const running = (conversation: Conversation) => conversation.turns.find((turn) => !ended(turn.run));

/** A setup conversation and the regular panel follow their own sessions, turns and decisions. */
export function createConversationStore(mode: "regular" | "setup" | "identity" | "private") {
  const voiceOwner = Symbol(mode);
  // Both views use the same conversation. Switching views must not silently restore a cleared scope.
  const exitedProject: { current?: string } = {};
  // The panel and full page take turns editing the same unsent question in this tab.
  const draft: { current?: { scope: string; text: string; tokens?: PromptToken[]; dictated: boolean; selected: RunSourceSelection[] } } = {};
  let generation = 0;
  let state: Conversation = { turns: [] };
  // The id of the conversation the first message will begin, once a file was uploaded for it: both go to one place.
  let upcoming: string | undefined;
  const listeners = new Set<() => void>();
  const set = (next: Conversation) => { state = next; for (const listener of listeners) listener(); };
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
  const useConversation = () => useSyncExternalStore(subscribe, () => state);

  function update(runId: string, change: (turn: Turn) => Turn) {
    set({ ...state, turns: state.turns.map((turn) => turn.run.id === runId ? change(turn) : turn) });
  }

  const following = new Map<string, EventSource>();

  const checkedAnswers = visibleAnswers({
    readable: id => !document.hidden && state.turns.some(turn => turn.run.id === id && ended(turn.run)),
    read: id => callCapability<{ run: RunView }>("copilot.run.read", { id }).then(answer => answer.run),
    show(id, run, speak) {
      recheckSpokenSource(voiceOwner, id, run.answer);
      update(id, () => keptTurn(run));
      if (speak && run.state === "done") answered(run, voiceOwner);
    },
    hide(id) {
      recheckSpokenSource(voiceOwner, id);
      const turn = state.turns.find(turn => turn.run.id === id);
      if (turn?.run.answer || turn?.run.sourceCitations?.length) update(id, current => ({
        ...current, run: { ...current.run, answer: "", sourceCitations: undefined }, parts: current.parts.filter(part => part.kind !== "text"),
      }));
    },
  });

  /** Follows a run's events from the last one the turn has, until it ends. */
  function follow(runId: string) {
    const turn = state.turns.find((each) => each.run.id === runId);
    if (!turn || following.has(runId) || (ended(turn.run) && turn.parts.length > 0)) return;
    const source = new EventSource(`${runEventsRoute(runId)}?after=${turn?.seq ?? 0}`);
    following.set(runId, source);
    const stop = () => { source.close(); following.delete(runId); };
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as RunEvent;
      update(runId, (current) => apply(current, event));
      if (event.type !== "run.finished") return;
      stop();
      // An answer that arrived just now is read to a person who chose that, while they follow the conversation (V5).
      const finished = state.turns.find((each) => each.run.id === runId)?.run;
      if (finished?.sourceSelection?.length || finished?.searchSources) checkedAnswers.finished(runId);
      else if (finished && event.state === "done") answered(finished, voiceOwner);
    };
    source.onerror = () => {
      // The stream ended or broke: read the run as it is, and follow it again while it goes on.
      stop();
      const current = state.turns.find(turn => turn.run.id === runId)?.run;
      if (current?.sourceSelection?.length || current?.searchSources) {
        void callCapability<SessionView>("copilot.session.read", { id: current.session, deferSourceAnswers: true }).then(view => {
          const run = view.turns.find(turn => turn.id === runId);
          if (!run) return;
          if (!ended(run)) return void setTimeout(() => follow(runId), 1000);
          update(runId, () => keptTurn(run));
          checkedAnswers.finished(runId);
        }, () => undefined);
        return;
      }
      void callCapability<{ run: RunView }>("copilot.run.read", { id: runId }).then(({ run }) => {
        if (!ended(run)) return void setTimeout(() => follow(runId), 1000);
        update(runId, (current) => {
          const { ask: _ask, ...rest } = current;
          return { ...rest, run: { ...current.run, state: run.state, ...(run.context ? { context: run.context } : {}), ...(run.attachments ? { attachments: run.attachments } : {}), ...(run.error ? { error: run.error } : {}), answer: run.answer || current.run.answer }, parts: current.parts.length ? current.parts : keptTurn(run).parts };
        });
      }, () => undefined);
    };
  }

  /**
   * Says something to Copilot: a new turn with what is open now, or, while a turn is going, something it takes in at
   * its next step. A prompt that was said goes the same way as a typed one, with the same context (VOI-020, VOI-021);
   * `input` only tells the conversation to show it as spoken.
   */
  async function say(prompt: string, input: PromptInput = "text", action?: SurfaceAction, checkedGeneration?: number, options?: { documents?: string[]; sourceSelection?: RunSourceSelection[]; attachments?: RunAttachment[]; summarizeAttachment?: boolean; refresh?: boolean }) {
    const text = prompt.trim();
    const summaryRequest = options?.summarizeAttachment;
    if (state.opening && !summaryRequest) return;
    if (state.pending && (!summaryRequest || state.pending.attachments?.[0]?.id === options.attachments?.[0]?.id)) return;
    const sourceSelection = options?.sourceSelection?.length ? options.sourceSelection : undefined;
    if (sourceSelection && (action || mode === "setup" || mode === "identity")) return;
    if (!text || (mode === "private" && (!state.session || action)) || (action && surfaceGeneration() !== checkedGeneration)) return;
    const chatSummary = action === "summarizeChat" || action === "summarizeChatWithDocuments" || action === "summarizeUnreadChat" ? action : undefined;
    const lookup = mode === "regular" && !options?.refresh && (summaryRequest || chatSummary);
    // A shortcut invoked by another page must not write that page's content into a pinned history.
    if (lookup || (action && !options?.refresh && state.binding && !matchesPage(state.binding, describeSurface()))) startOver();
    const revision = generation;
    // A new prompt ends whatever answer is being read aloud, at once.
    stopReading();
    const current = running(state);
    const how = input === "voice" ? { input } : {};
    try {
      if (current) {
        if (action || sourceSelection || options?.attachments?.length) return;
        await callCapability("copilot.run.steer", { id: current.run.id, text, ...how });
        return;
      }
      const attachments = options?.attachments?.length ? options.attachments : undefined;
      set({ ...state, error: undefined, pending: { prompt: text, attachments } });
      const setup = setupContext(state.turns[0]?.run.context?.providerId)
        ?? (mode === "identity" ? IDENTITY_CONTEXT : mode === "setup" ? SETUP_CONTEXT : undefined);
      const draftTarget = action === "draftChatReply" ? surfaceDraftTarget() : undefined;
      // A question limited to chosen sources must never include the open app.
      const fixed = !action || options?.refresh ? state.binding?.surface : undefined;
      const context = mode === "private" || sourceSelection || summaryRequest ? undefined : await captureContext(setup, fixed);
      if (revision !== generation || (action && surfaceGeneration() !== checkedGeneration)) return;
      let session = state.session ?? upcoming;
      if (lookup) {
        const source = summaryRequest ? attachments?.[0] : context;
        if (!source) return;
        session = await summarySession(source, chatSummary);
        if (!session || revision !== generation) return;
        try {
          const kept = await readSession(session);
          if (revision === generation) restore(kept);
          return;
        } catch (error) {
          // A failed history read should never silently spend a model call.
          if (!(error instanceof CapabilityRefusal) || error.code !== "not_found") throw error;
        }
        if (revision !== generation || (action && surfaceGeneration() !== checkedGeneration)) return;
      }
      if (action === "referenceDocuments" && options?.documents) {
        if (!context) return;
        const [open] = context.resources;
        if (!open) return;
        context.resources = [open, ...options.documents.map(id => ({ ...open, id }))];
        delete context.contentRefs;
        delete context.selection;
        delete context.viewState;
      }
      const purpose = action && surfaceAction(action);
      const passage = action === "suggestRewrite" || action === "proofreadPassage" ? documentPassage(context) : undefined;
      const summary = action === "inlineDocumentSummary" ? inlineDocument(context) : undefined;
      const box = action === "reviseSlideText" || action === "bulletSlideText" ? slideTextBox(context) : undefined;
      const title = action === "suggestSlideTitle" ? slideTitle(context) : undefined;
      const shortcut = purpose ? { [purpose.field]: purpose.action } : {};
      const run = await callCapability<RunView>("copilot.run.start", {
        prompt: text,
        ...how,
        ...shortcut,
        ...(summaryRequest && { summarizeAttachment: true }),
        ...(sourceSelection && { sourceSelection }),
        ...(attachments ? { attachments: attachments.map((item) => item.id) } : {}),
        ...(session ? { session } : {}),
        ...(context && (state.binding || chatSummary) && { pinContext: true }),
        ...(context ? { context } : {}),
      });
      if (revision !== generation) return;
      upcoming = undefined;
      const startedRun: RunView = !run.attachments?.length && attachments ? { ...run, attachments } : run;
      if (mode === "regular" && !lookup) rememberPin(startedRun.session);
      const binding = lookup ? historyBinding({ id: startedRun.session, turns: [startedRun] }, workspace()) : state.binding;
      if (!state.turns.some(turn => turn.run.id === startedRun.id)) set({ session: startedRun.session, binding, turns: [...state.turns, { run: startedRun, parts: [], seq: 0, ...(draftTarget && { draftTarget }), ...(passage && { passage }), ...(box && action === "bulletSlideText" && { bullets: true }), ...(action === "proofreadPassage" && { proofreading: "review" as const }), ...(title && { title }), ...(box && { box }), ...(summary && { summary }) }] });
      follow(startedRun.id);
      return true;
    } catch (error) {
      if (revision === generation) set({ ...state, error: messageOf(error) });
    } finally {
      if (revision === generation && state.pending) set({ ...state, pending: undefined });
    }
  }

  async function answer(turn: Turn, allow: boolean) {
    if (!turn.ask) return;
    try {
      // The question is a request for the confirmation of that act (AP3): it is decided as any request is, by its person.
      await callCapability(requestOperations.decide.id, { id: turn.ask.id, decision: allow ? "approve" : "decline" });
    } catch (error) {
      if (!(error instanceof CapabilityRefusal && error.code === "conflict")) set({ ...state, error: messageOf(error) });
    }
  }

  async function stop() {
    const current = running(state);
    if (!current) return;
    try {
      const run = await callCapability<RunView>("copilot.run.cancel", { id: current.run.id });
      update(run.id, (turn) => {
        const { ask: _ask, ...rest } = turn;
        return { ...rest, run: { ...turn.run, state: run.state } };
      });
    } catch (error) {
      set({ ...state, error: messageOf(error) });
    }
  }

  /** The folder of the person's Drive that files uploaded to this conversation go to, `Copilot/<conversation>`. */
  async function uploadFolder(): Promise<string> {
    const conversation = state.session ?? (upcoming ??= crypto.randomUUID());
    const { folder } = await callCapability<{ folder: string }>(capability("copilot.upload.prepare"), { conversation });
    return folder;
  }

  /** A new conversation. A run still going goes on, and stays in the history. */
  function startOver() {
    generation++;
    draft.current = undefined;
    upcoming = undefined;
    if (mode === "private") {
      checkedAnswers.refresh("hidden");
      for (const stream of following.values()) stream.close();
      following.clear();
    }
    stopReading();
    set(mode === "private" ? { session: state.session, turns: [] } : { turns: [] });
  }

  const workspace = () => currentSession()?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const readSession = (id: string) => callCapability<SessionView>("copilot.session.read", { id, deferSourceAnswers: true });

  function restore(kept: SessionView, before = state.turns) {
    // A turn still going is replayed from its first event, so that its text is not shown twice.
    const turns = kept.turns.map(turn => {
      const checked = turn.sourceSelection?.length || turn.searchSources;
      const current = mode === "private" || checked ? state.turns.find(each => each.run.id === turn.id) : undefined;
      if (checked && ended(turn)) return current && ended(current.run) ? current : keptTurn(turn);
      if (current && (!ended(turn) || ended(current.run) || following.has(turn.id))) return current;
      // Reopening a run needs its earlier events, including a pending confirmation.
      following.get(turn.id)?.close();
      following.delete(turn.id);
      return ended(turn) ? keptTurn(turn) : { run: turn, parts: [], seq: 0 };
    });
    // A typed or spoken turn may have been accepted while the private thread was reloading.
    if (mode === "private") turns.push(...state.turns.filter(turn => !before.includes(turn) && !turns.some(each => each.run.id === turn.run.id)));
    upcoming = undefined;
    set({ session: kept.id, turns, ...(mode === "regular" && { binding: historyBinding(kept, workspace()) }), ...(mode === "private" && { pending: state.pending }) });
    for (const turn of kept.turns) if (!ended(turn)) follow(turn.id);
  }

  function pin(binding?: Binding) {
    if (mode !== "regular" || state.binding?.summary || state.pending || state.opening || running(state)) return;
    if (state.session) rememberPin(state.session, state.turns.at(-1)?.run.id, binding);
    set({ ...state, binding });
  }

  function refreshSummary(prompt: string) {
    const binding = state.binding;
    if (!binding?.summary || running(state) || state.pending) return;
    if (binding.summary === "file") {
      if (binding.file) return say(prompt, "text", undefined, undefined, { refresh: true, summarizeAttachment: true, attachments: [binding.file] });
      return;
    }
    return say(prompt, "text", binding.summary, surfaceGeneration(), { refresh: true });
  }

  /** Opens a conversation from the history, and follows its turn still going. */
  async function open(session: string) {
    if (mode !== "private") stopReading();
    if (mode === "regular") {
      generation++;
      draft.current = undefined;
      upcoming = undefined;
      // History closes immediately. Do not let a follow-up go to the previous conversation during the read.
      set({ turns: [], opening: true });
    }
    const revision = generation;
    const before = state.turns;
    try {
      const kept = await readSession(session);
      if (revision === generation) restore(kept, before);
    } catch (error) {
      if (revision === generation) set({ ...state, opening: false, error: messageOf(error) });
    }
  }

  async function remove(session: string) {
    await callCapability("copilot.session.remove", { id: session });
    rememberPin(session);
    if (state.session === session) startOver();
  }

  function discardSummary(runId: string) {
    update(runId, turn => turn.summary ? { ...turn, summaryDiscarded: true } : turn);
  }

  function dismissCorrections(runId: string) {
    update(runId, turn => turn.proofreading === "review" ? { ...turn, proofreading: "dismissed" } : turn);
  }
  const dismissError = () => set({ ...state, error: undefined });
  return { voiceOwner, draft, exitedProject, get generation() { return generation; }, useConversation, say, stop, answer, startOver, open, remove, pin, refreshSummary, uploadFolder, checkedAnswers, dismissError, dismissCorrections, discardSummary };
}

export const conversationStore = createConversationStore("regular");
export const { useConversation, say, stop, answer, startOver, open, remove, dismissError } = conversationStore;
