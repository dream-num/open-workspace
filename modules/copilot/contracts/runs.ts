import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";
import type { UsedSkill } from "@open-workspace/core/skills";
import type { AdminSurfaceContext, ContentRef, ContextEnvelope } from "@open-workspace/core/surface";
import type { AgentPersona } from "./agent.ts";
import type { RunTime, TimeAsk, TimeFrame } from "./time.ts";

/*
 * Sessions, runs and what a run says while it works (COP-05, COP-08, COP-11, COP-12; docs/design/copilot.md, section 5).
 * A session is a conversation; a run is one turn of it, from a person's prompt to Copilot's answer, with the tool calls
 * made on the way. The events of a run are Copilot's own meaning of an interaction: the panel shows them, and an
 * interaction adapter such as AG-UI's maps them, so turning an adapter off touches nothing else (SAT-05). They are not
 * business events and do not enter the bus.
 */

/** What Copilot sees of a surface, after the server checked the page's claim. */
export type Sight =
  /** A context provider said what is selected, and content can be read on demand. */
  | "content"
  /** The app has no provider: Copilot knows which file is open, not what is selected in it. */
  | "file"
  /** The app has no provider and no file is open: Copilot knows which app and page, nothing of what they show. */
  | "page";

/** A resource of an envelope that the caller may reach. */
export interface ContextResource {
  ref: ResourceRef;
  name?: string;
  /** For a file, its kind: `sheet`, `doc`. */
  kind?: string;
  /** The revision of its content the server read. */
  revision?: number;
  /** Whether the file is protected (decision 0044): models never receive or change it. */
  protected?: boolean;
  may: { read: boolean; edit: boolean };
}

/** Copilot’s restricted setup surface, available only in an administrator’s own conversation. */
export const SETUP_CONTEXT = "admin.setup";
export const IDENTITY_CONTEXT = "copilot.setup.identity";

export function setupContext(provider?: string) {
  return provider === SETUP_CONTEXT || provider === IDENTITY_CONTEXT ? provider : undefined;
}

/** A suggestion made in the introduction. Only the person may apply it, at the version the agent read. */
export interface IdentityProposal { name: string; persona: AgentPersona; expectedVersion: number }
/** The organization feature whose confirmed model handles interactive conversations. */
export const COPILOT_FEATURE = "copilot.assistant";

/** An envelope as the server took it: what of it the caller may reach, and what Copilot sees. */
export interface ResolvedContext {
  contextId: string;
  moduleId: string;
  surfaceId: string;
  providerId: string;
  sight: Sight;
  resources: ContextResource[];
  /** What was named and is out of the caller's reach, or does not exist, with why. */
  refused: { ref: ResourceRef; reason: string }[];
  selection?: unknown;
  viewState?: unknown;
  /** Structured operational context from Admin console pages (Part O.5). */
  adminContext?: AdminSurfaceContext;
  /** Only for the resources kept. */
  contentRefs: ContentRef[];
  /** What Copilot sees here, in a sentence. */
  note: string;
  /** The clock, the time zone, the week rule, the language and the context's version a run started now reads in (G8, GLB-051). */
  time?: TimeFrame;
}

export const runStates = ["running", "waiting", "done", "failed", "cancelled"] as const;
export type RunState = (typeof runStates)[number];
export const endedStates: readonly RunState[] = ["done", "failed", "cancelled"];

/**
 * The resource a run works on and the revision it read. It stays the run's while the person moves to another page
 * (COP-05, SAT-02); before a call changes it, its revision is compared again.
 */
export interface RunTarget { resource: ResourceRef; name?: string; revision?: number }

export const stepOutcomes = ["running", "waiting", "done", "failed", "refused", "declined", "conflict", "proposed"] as const;
/** How a tool call ended: `refused` by the gate, `declined` by the person, `conflict` when the target moved on, `proposed` to the person by a run of the agent on its own (WA2). */
export type StepOutcome = (typeof stepOutcomes)[number];

/** One capability Copilot called during a run, as the conversation shows it. */
export interface RunStep {
  call: string;
  capability: string;
  effect: CapabilityDefinition["effect"];
  /** The capability's first sentence. */
  title: string;
  /** Whether the call named the run's target. */
  target: boolean;
  outcome: StepOutcome;
  /** A confirmed Drive output of this call. Resolve its current metadata as the viewer. */
  outputFile?: string;
  reason?: string;
  at: number;
  endedAt?: number;
}

/**
 * How a person gave a prompt (VOI-020; docs/design/voice-input.md, section 7): typed, or spoken into the composer's
 * voice input. A spoken prompt is a prompt like any other, with the same context and the same delegation; the
 * conversation only shows that it was said. A run keeps `voice` and leaves a typed prompt unmarked.
 */
export const promptInputs = ["text", "voice"] as const;
export type PromptInput = (typeof promptInputs)[number];
export { COPILOT_VOICE_USE } from "@open-workspace/core/voice";

/**
 * A question the run waits on: may it make this call? It is a request for the confirmation of that one act (AP3):
 * `id` is the request's, decided on its page (`link`) or by `workspace.request.decide`, by the person signed in.
 */
export interface RunAsk {
  id: string; call: string; capability: string; effect: CapabilityDefinition["effect"]; question: string; link?: string;
  /** What the call would be made with, so that its person sees what they allow: whom a file is shared with, what is sent. */
  input?: unknown;
}

/** A Drive file attached to a Copilot turn: uploaded into the conversation's folder in the person's Drive, or picked from Drive. */
export interface RunAttachment {
  id: string;
  name: string;
  kind: string;
  mediaType?: string;
  size?: number;
  /** Runtime availability state when reading historical turns; omitted or `ok` while readable. */
  state?: "ok" | "trashed" | "deleted" | "restricted";
}

export interface RunView {
  id: string;
  session: string;
  state: RunState;
  prompt: string;
  /** `voice` when the person said the prompt; left out for a typed one. */
  input?: "voice";
  /** The person sent a recording they can replay in this conversation. */
  voiceMessage?: true;
  /** Drive files attached to this turn for on-demand reading or vision input. */
  attachments?: RunAttachment[];
  /** A private Flow draft saved in this turn, opened in its permission-checked editor. */
  flowDraft?: string;
  /** The answer as far as it is written. */
  answer: string;
  target?: RunTarget;
  /** What Copilot saw when the run started. */
  context?: Pick<ResolvedContext, "moduleId" | "surfaceId" | "providerId" | "sight" | "note"> & {
    resources: ResourceRef[];
    identityProposal?: IdentityProposal;
    slideParagraphs?: string[][];
    /** A fixed source is a reference, never a saved copy of the selection or editor state. */
    pinned?: { name: string; contentRefs: ContentRef[]; summary?: Exclude<ChatAction, "draftChatReply"> };
  };
  /** The version of the profile in effect the run used. */
  profileVersion: string;
  /** The agent provider that ran it, and the use of a model it asked for. */
  provider: string;
  use: string;
  startedAt: number;
  endedAt?: number;
  error?: string;
  steps: RunStep[];
  ask?: RunAsk;
  /** The person's skills the run was given (WA6): named with @ or given, then those whose line fitted. */
  skills?: UsedSkill[];
  sourceSelection?: RunSourceSelection[];
  /** A personal search returned workspace evidence without restricting the person's choice of tools. */
  searchSources?: true;
  sourceCitations?: RunSourceCitation[];
  /**
   * The time the run reads its prompt in, fixed when it started, and the expressions of time it found, worked out (G8).
   * A run that resumes later keeps reading under it; what it may do is asked again at every call.
   */
  time?: RunTime;
}

export interface SessionSummary { id: string; title: string; createdAt: number; updatedAt: number; runs: number }
export interface SessionView extends SessionSummary { turns: RunView[] }

type RunEventOf<Type extends string, Data> = { type: Type; seq: number; run: string; at: number } & Data;
/** What a run says while it works, in order, each with its number in the run. */
export type RunEvent =
  | RunEventOf<"run.started", { session: string; prompt: string; input?: "voice"; target?: RunTarget; skills?: UsedSkill[]; attachments?: RunAttachment[] }>
  | RunEventOf<"text.delta", { message: string; delta: string }>
  | RunEventOf<"text.done", { message: string; text: string }>
  | RunEventOf<"tool.started", { call: string; capability: string; title: string; effect: RunStep["effect"]; input: unknown; target: boolean }>
  | RunEventOf<"tool.ended", { call: string; outcome: StepOutcome; reason?: string; summary?: string; outputFile?: string }>
  | RunEventOf<"ask", { ask: RunAsk }>
  | RunEventOf<"answered", { ask: string; allowed: boolean }>
  | RunEventOf<"steered", { text: string; input?: "voice" }>
  | RunEventOf<"state", { state: RunState }>
  | RunEventOf<"feedback.submitted", { feedbackId: string; outputId: string; verdict: "good" | "bad" | "problem"; reasons?: string[]; channel?: string }>
  | RunEventOf<"run.finished", { searchSources?: true; state: "done" | "failed" | "cancelled"; error?: string; flowDraft?: string; identityProposal?: IdentityProposal; slideParagraphs?: string[][] }>;
export type RunEventType = RunEvent["type"];

/**
 * What an agent provider really does (COP-08). Where it lacks something, the client steps down and says so: without
 * `resume`, a run cut off by a restart is ended, not continued.
 */
export interface AgentSupports { streaming: boolean; tools: boolean; state: boolean; cancel: boolean; resume: boolean }

/** A Mail shortcut restricts the run to the selected conversation and never offers a send action. */
export const mailActions = ["summarizeConversation", "draftReply"] as const;
export type MailAction = typeof mailActions[number];

/** Chat shortcuts read only the chosen timeline or thread. A reply stays with its author until they choose to send it. */
export const chatActions = ["summarizeChat", "summarizeUnreadChat", "summarizeChatWithDocuments", "draftChatReply"] as const;
export type ChatAction = typeof chatActions[number];

const pinnedIdentifiers = ["id", "conversation", "thread", "mailbox", "message", "sheetId", "slideId", "path", "decision"];

/** A single resource can contain several messages, threads, sheets or slides. */
export function samePinnedContent(pinned: ContentRef[] = [], current: ContentRef[] = []) {
  return pinned.length === current.length && pinned.every((ref, index) => {
    const other = current[index];
    return ref.capability === other.capability && pinnedIdentifiers.every(key => ref.input[key] === other.input[key]);
  });
}

/** Only keep identifiers for future reads. A selection, a draft or a revision belongs to one visit. */
export function pinnedContext(context: ResolvedContext, action?: ChatAction) {
  const main = context.resources[0];
  if (!main || context.resources.length !== 1 || context.refused.length || main.protected || !main.may.read || context.moduleId === "admin") return;
  // A selected HTML element is addressed by its offset in a specific draft revision.
  if (context.providerId === "sites.part") return;
  if (context.moduleId === "chat" && !context.contentRefs.some(ref => ref.capability === "chat.message.list")) return;
  const view = context.viewState;
  const chatName = context.moduleId === "chat" && view && typeof view === "object" && "conversationName" in view
    ? view.conversationName : undefined;
  const name = typeof chatName === "string" && chatName.trim() ? chatName : main.name || main.ref.id;
  const contentRefs = context.contentRefs.map(({ resource, capability, description, input }) => {
    const ids: Record<string, unknown> = {};
    for (const key of pinnedIdentifiers) {
      if (typeof input[key] === "string") ids[key] = input[key];
    }
    if (capability === "chat.message.list") {
      ids.forAssistant = true;
      if (input.unreadOnly === true) ids.unreadOnly = true;
    }
    return { resource, capability, description, input: ids };
  });
  return { name, contentRefs, ...(action && action !== "draftChatReply" ? { summary: action } : {}) };
}

/** `bulletSlideText` rewords the selected text box as one short bullet per paragraph, which become bullets when applied (BP19). */
export const slideActions = ["summarizeSlide", "suggestSlideTitle", "reviseSlideText", "bulletSlideText"] as const;
export type SlideAction = typeof slideActions[number];

export const sheetActions = ["summarizeSheet", "explainSelection"] as const;
export type SheetAction = typeof sheetActions[number];

/** A finished proofreadPassage returns the replacement, or an empty answer when the selected text needs no change. */
export const docActions = ["summarizePassage", "suggestRewrite", "proofreadPassage", "summarizeDriveDocument", "referenceDocuments", "inlineDocumentSummary"] as const;
export type DocAction = typeof docActions[number];

const surfaceActions = { slideAction: slideActions, docAction: docActions, chatAction: chatActions, mailAction: mailActions, sheetAction: sheetActions };
export type SurfaceAction = DocAction | ChatAction | MailAction | SheetAction | SlideAction;

export function surfaceAction(key: string) {
  for (const [field, actions] of Object.entries(surfaceActions)) {
    const action = actions.find(value => value === key);
    if (action) return { field, action };
  }
}

/** Each Drive selection pairs the actual file kind and grant with exactly one whole-document read. */
function completeDriveReads(context: ResolvedContext) {
  if (context.moduleId !== "drive" || context.surfaceId !== "drive:selection" || context.refused.length ||
      context.resources.length !== context.contentRefs.length) return false;
  const ids = new Set(context.resources.map(({ ref }) => ref.id));
  return ids.size === context.resources.length && context.resources.every(({ ref, kind }, index) => {
    const source = context.contentRefs[index];
    return (kind === "doc" || kind === "smartdoc") && ref.type === "drive.file" && source.capability === "office.doc.read" &&
      source.resource.workspace === ref.workspace && source.resource.type === ref.type && source.resource.id === ref.id &&
      source.input.id === ref.id && Object.keys(source.input).length === 1;
  });
}

export function driveDocument(context?: ResolvedContext | null) {
  if (context?.providerId === "drive.document" && context.resources.length === 1 && completeDriveReads(context)) return context.resources[0].ref;
}

export function hasDriveDocuments(context?: ResolvedContext | null) {
  return context?.providerId === "drive.documents" && context.resources.length >= 2 && completeDriveReads(context);
}

/** The saved native title currently open in the presentation editor. Only its address is captured. */
export function slideTitle(context?: { moduleId: string; providerId?: string; selection?: unknown; contentRefs?: ContentRef[] } | null) {
  if (context?.moduleId !== "office" || context.providerId !== "office.slide") return;
  const slideId = (context.selection as { slide?: unknown } | undefined)?.slide;
  const source = context.contentRefs?.find(entry => entry.capability === "office.slide.read" && entry.input.titleRevision !== undefined);
  if (!source || typeof slideId !== "string" || !slideId || source.input.slideId !== slideId ||
      source.resource.type !== "drive.file" || source.input.id !== source.resource.id || Object.keys(source.input).length !== 3) return;
  const revision = source.input.titleRevision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
  return { workspace: source.resource.workspace, id: source.resource.id, slideId, revision };
}

/**
 * The open presentation at its saved revision, where its editor works on the collaboration service (BP19): what
 * generated slides are added to. A standalone snapshot or an unsaved presentation offers none.
 */
/**
 * Why slides cannot be added to the open presentation now, where it is one (BP19): the person may only read it, their
 * own changes are still being saved, or it is a snapshot that is not on the collaboration service.
 */
export function presentationBlocked(context?: { moduleId: string; providerId?: string; viewState?: unknown; resources?: readonly unknown[] } | null) {
  if (context?.moduleId !== "office" || context.providerId !== "office.slide") return;
  const state = (context.viewState as { presentation?: { revision?: unknown; unsaved?: unknown; standalone?: unknown } } | undefined)?.presentation;
  // The server's resolved context says what the person may do; the page's own description says nothing of it.
  if ((context.resources?.[0] as { may?: { edit?: boolean } } | undefined)?.may?.edit === false) return "readOnly" as const;
  if (state?.unsaved) return "unsaved" as const;
  if (!state || state.standalone || typeof state.revision !== "number") return "standalone" as const;
}

export function openPresentation(context?: { moduleId: string; providerId?: string; viewState?: unknown; selection?: unknown; contentRefs?: ContentRef[] } | null) {
  if (context?.moduleId !== "office" || context.providerId !== "office.slide") return;
  const whole = context.contentRefs?.find(entry => entry.capability === "office.slide.read" && Object.keys(entry.input).length === 1 &&
    entry.resource.type === "drive.file" && entry.input.id === entry.resource.id);
  const revision = (context.viewState as { presentation?: { revision?: unknown } } | undefined)?.presentation?.revision;
  if (!whole || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
  const slide = (context.selection as { slide?: unknown } | undefined)?.slide;
  return { workspace: whole.resource.workspace, id: whole.resource.id, revision, ...(typeof slide === "string" && slide && { slide }) };
}

/**
 * Why a draft cannot be placed into the open document now, where it is a doc or smart doc (BP19, GEN-015): it is
 * protected, the person may only read it, their latest changes are still being saved, or it is a standalone snapshot.
 */
export function documentBlocked(context?: { moduleId: string; providerId?: string; viewState?: unknown; resources?: readonly unknown[] } | null) {
  if (context?.moduleId !== "office" || (context.providerId !== "office.doc" && context.providerId !== "office.smartdoc")) return;
  const resource = context.resources?.[0] as { protected?: boolean; may?: { edit?: boolean } } | undefined;
  if (resource?.protected) return "protected" as const;
  if (resource?.may?.edit === false) return "readOnly" as const;
  const state = (context.viewState as { document?: { revision?: unknown; unsaved?: unknown; standalone?: unknown } } | undefined)?.document;
  if (state?.unsaved) return "unsaved" as const;
  if (!state || state.standalone || typeof state.revision !== "number") return "standalone" as const;
}

/**
 * The open doc or smart doc at its saved collaboration revision (BP19; GEN-005, GEN-006): what a reviewed draft is
 * inserted into or replaces. A standalone snapshot or an unsaved document offers none.
 */
export function openDocument(context?: { moduleId: string; providerId?: string; viewState?: unknown; contentRefs?: ContentRef[] } | null) {
  if (context?.moduleId !== "office" || (context.providerId !== "office.doc" && context.providerId !== "office.smartdoc")) return;
  const source = context.contentRefs?.find(entry => entry.capability === "office.doc.read" &&
    entry.resource.type === "drive.file" && entry.input.id === entry.resource.id);
  const state = (context.viewState as { document?: { revision?: unknown; beforeParagraph?: unknown } } | undefined)?.document;
  const revision = state?.revision;
  if (!source || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
  const beforeParagraph = typeof state?.beforeParagraph === "string" && state.beforeParagraph ? state.beforeParagraph : undefined;
  return { workspace: source.resource.workspace, id: source.resource.id, revision, ...(beforeParagraph && { beforeParagraph }) };
}

/**
 * Why a Sheets AI action cannot modify the open spreadsheet now (BP28; SAI-004): it is protected, the person may only
 * read it, their latest changes are still being saved, or it is a standalone snapshot.
 */
export function sheetBlocked(context?: { moduleId: string; providerId?: string; viewState?: unknown; resources?: readonly unknown[] } | null) {
  if (context?.moduleId !== "office" || context.providerId !== "office.sheet") return;
  const resource = context.resources?.[0] as { protected?: boolean; may?: { edit?: boolean } } | undefined;
  if (resource?.protected) return "protected" as const;
  if (resource?.may?.edit === false) return "readOnly" as const;
  const state = (context.viewState as { sheet?: { revision?: unknown; unsaved?: unknown; standalone?: unknown } } | undefined)?.sheet;
  if (state?.unsaved) return "unsaved" as const;
  if (!state || state.standalone || typeof state.revision !== "number") return "standalone" as const;
}

/**
 * The open spreadsheet at its saved collaboration revision, with active sheet name and optional selection range (BP28).
 */
export function openSheet(context?: { moduleId: string; providerId?: string; viewState?: unknown; selection?: unknown; contentRefs?: ContentRef[] } | null) {
  if (context?.moduleId !== "office" || context.providerId !== "office.sheet") return;
  const source = context.contentRefs?.find(entry => entry.capability === "office.sheet.read" &&
    entry.resource.type === "drive.file" && entry.input.id === entry.resource.id);
  const view = context.viewState as { activeSheet?: unknown; sheet?: { revision?: unknown } } | undefined;
  const revision = view?.sheet?.revision;
  if (!source || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
  const selection = context.selection as { sheet?: unknown; range?: unknown } | undefined;
  const sheet = typeof selection?.sheet === "string" && selection.sheet
    ? selection.sheet
    : typeof view?.activeSheet === "string" && view.activeSheet ? view.activeSheet : undefined;
  const range = typeof selection?.range === "string" && selection.range ? selection.range : undefined;
  return { workspace: source.resource.workspace, id: source.resource.id, revision, ...(sheet && { sheet }), ...(range && { range }) };
}

/** One selected text box and its saved revision. Its words are fetched only after the author requests them. */
export function slideTextBox(context?: { moduleId: string; providerId?: string; selection?: unknown; contentRefs?: ContentRef[] } | null) {
  if (context?.moduleId !== "office" || context.providerId !== "office.slide") return;
  const selection = context.selection as { slide?: unknown; element?: unknown } | undefined;
  if (!selection || typeof selection.slide !== "string" || !selection.slide || typeof selection.element !== "string" || !selection.element) return;
  const source = context.contentRefs?.find(entry => entry.capability === "office.slide.read" &&
    entry.input.slideId === selection.slide && entry.input.element === selection.element && entry.input.expectedRevision !== undefined);
  const revision = source?.input.expectedRevision;
  if (!source || source.resource.type !== "drive.file" || source.input.id !== source.resource.id || Object.keys(source.input).length !== 4 ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
  return { workspace: source.resource.workspace, id: source.resource.id, slideId: selection.slide, element: selection.element, revision };
}

export interface DocumentPassage {
  workspace: string;
  id: string;
  range: { start: number; end: number; revision: number; segment?: string };
}

/** The acknowledged main document revision used to propose and accept an inline summary. */
export function inlineDocument(context?: { moduleId: string; providerId?: string; contentRefs?: ContentRef[]; viewState?: unknown } | null) {
  if (context?.moduleId !== "office" || (context.providerId !== "office.doc" && context.providerId !== "office.smartdoc")) return;
  const [ref] = context.contentRefs ?? [];
  if (context.contentRefs?.length !== 1 || ref?.capability !== "office.doc.read" || ref.resource.type !== "drive.file" ||
      ref.input.id !== ref.resource.id || ref.input.range !== undefined) return;
  const view = (context.viewState as { inlineSummary?: { revision?: unknown; beforeParagraph?: unknown } } | undefined)?.inlineSummary;
  const revision = ref.input.summaryRevision ?? view?.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
  const before = view?.beforeParagraph;
  return { workspace: ref.resource.workspace, id: ref.resource.id, revision, ...(typeof before === "string" && before && { beforeParagraph: before }) };
}

export function documentPassage(context?: { moduleId: string; providerId?: string; selection?: unknown; contentRefs?: ContentRef[] } | null): DocumentPassage | undefined {
  const source = context?.contentRefs?.[0];
  if (context?.moduleId !== "office" || (context.providerId !== "office.doc" && context.providerId !== "office.smartdoc") ||
      context.contentRefs?.length !== 1 || source?.capability !== "office.doc.read" || source.resource.type !== "drive.file" ||
      source.input.id !== source.resource.id || !source.input.range || typeof source.input.range !== "object") return;
  const { start, end, revision, segment } = source.input.range as Record<string, unknown>;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 || typeof end !== "number" || !Number.isSafeInteger(end) || end <= start ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || (segment !== undefined && (typeof segment !== "string" || !segment))) return;
  const selected = context.selection as Record<string, unknown> | undefined;
  if (selected?.start !== start || selected.end !== end || selected.segment !== segment) return;
  return { workspace: source.resource.workspace, id: source.resource.id, range: { start, end, revision, ...(typeof segment === "string" ? { segment } : {}) } };
}

export function matchesPassage(expected: DocumentPassage, input: Record<string, unknown>) {
  const range = input.range as Record<string, unknown> | undefined;
  return input.id === expected.id && range?.start === expected.range.start && range.end === expected.range.end &&
    range.revision === expected.range.revision && range.segment === expected.range.segment;
}

/** UTF-16 offsets refer to the submitted prompt. A follow-up can inherit a project without repeating its name. */
export interface ProjectSelection {
  kind: "project";
  projectId: string;
  linkedSince?: number;
  mentions?: { start: number; end: number }[];
}

/** Personal secretary sources chosen for one question. Connection IDs bind the precise remote account. */
export type RunSourceSelection =
  | ProjectSelection
  | { kind: "connection"; connector: string; connection: string; authorization?: string }
  | { kind: "workspace"; type: string };

/** A source the server read and can still verify for the person viewing this turn. */
export type RunSourceCitation =
  | { kind: "project"; projectId: string; title: string; items: { label: string; href: string }[] }
  | ({ kind: "connection"; connector: string; connection: string; operation: string } & ExternalRecordReference)
  | { kind: "workspace"; passage: KnowledgePassage };

export interface StartRun {
  /** If present, only the chosen accounts and workspace source types may be read during this turn. */
  sourceSelection?: RunSourceSelection[];
  slideAction?: SlideAction;
  sheetAction?: SheetAction;
  docAction?: DocAction;
  chatAction?: ChatAction;
  mailAction?: MailAction;
  prompt: string;
  /** How the prompt was given; `text` when left out. */
  input?: PromptInput;
  /** The conversation to continue; one the caller does not have yet starts under this id. Left out, a new one starts. */
  session?: string;
  context?: ContextEnvelope;
  /** Remember this turn's checked resource references for follow-ups from other pages. */
  pinContext?: boolean;
  /** Skills of the caller's to apply, by id, as the composer's @ chose them (WA6); `@name` in the prompt names them too. */
  skills?: string[];
  /** Drive file ids attached to this turn (max 10): read on demand by tools, and raster images sent to vision models. */
  attachments?: string[];
  /** Read exactly one attached file before answering, without an app context or other tools. */
  summarizeAttachment?: boolean;
  /**
   * What the task names about time and language for itself (G8, GLB-052): the zone and week rule its expressions are
   * read in, the business calendar working days are counted by, and the language it answers in. Each holds for this
   * task only; none changes the person's settings, what they may do or where data may go.
   */
  timeZone?: TimeAsk["timeZone"];
  firstDayOfWeek?: TimeAsk["firstDayOfWeek"];
  businessCalendar?: TimeAsk["businessCalendar"];
  language?: string;
}

/**
 * Copilot's runs, for the ways in that show them: the panel's stream and the interaction adapters. Every method
 * acts as the context's caller, on their own runs only.
 */
export interface CopilotRuns {
  supports(): AgentSupports;
  start(input: StartRun, context: ExecutionContext): Promise<RunView>;
  read(run: string, context: ExecutionContext): Promise<RunView>;
  /** The events after `after`, and whether the run has ended. */
  events(run: string, after: number, context: ExecutionContext): Promise<{ events: RunEvent[]; ended: boolean }>;
  /** The events after `after` as they come, until the run ends or `signal` stops it. */
  follow(run: string, after: number, context: ExecutionContext, signal: AbortSignal): AsyncIterable<RunEvent>;
  /** Decides the request a run waits for, as its person signed in; an app or an agent is refused (AGP-035). */
  answer(run: string, ask: string, allow: boolean, context: ExecutionContext): Promise<RunView>;
  /** `input` says how the person gave it, as for a prompt. */
  steer(run: string, text: string, context: ExecutionContext, input?: PromptInput): Promise<RunView>;
  cancel(run: string, context: ExecutionContext): Promise<RunView>;
}

/**
 * The handle the server modules find `CopilotRuns` by: the shape of server-core's service tokens, which contracts may
 * not import. The Copilot module provides it; an interaction adapter requires it.
 */
export const COPILOT_RUNS: { readonly key: string; readonly description: string; readonly type?: CopilotRuns } = {
  key: "copilot.runs", description: "Copilot's runs, for the ways in that show them",
};

/** The page's stream of a run's events, as server-sent events. */
export const runEventsRoute = (run: string) => `/workspace-api/copilot/runs/${encodeURIComponent(run)}/events`;
