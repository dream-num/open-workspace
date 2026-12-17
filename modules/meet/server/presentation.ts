import { createHash, randomUUID } from "node:crypto";
import { namesAgent, personInPerson, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callAllows, callOver, hosts, type CallView, type ParticipantView } from "@open-workspace/core/call";
import { CALL_AGENT_DEFAULTS } from "@open-workspace/core/call-agent";
import {
  activePresentationPageId, applyPresentationOperation, isPresentableKind, navigationOperationForPage,
  pageSwitchTarget, PRESENTATION_DEFAULTS, presentationCapabilities, validatePresentationOperation,
  type CallPresentation, type PresentableKind, type PresentationEffectiveRights, type PresentationNarrationEnd,
  type PresentationNarrationSource, type PresentationNarrationState, type PresentationViewOperation,
  type PresentationViewState,
} from "@open-workspace/core/call-presentation";
import type { Availability } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { appointmentMark, carryAppointment, withAppointment, type AgentDelegations, type HostAct, type HostActs } from "@open-workspace/server-core/agent-delegations";
import { readableNow, type Audiences } from "@open-workspace/server-core/audiences";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CallAgentAnswers, CallAgents } from "@open-workspace/server-core/call-agents";
import type { CallPresentations, PresentationCollab, PresentationPageContent } from "@open-workspace/server-core/call-presentations";
import type { Bus } from "@open-workspace/server-core/bus";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import type { AgentAppointmentRecord, MeetingRecord } from "./repository.ts";
import { presentationPeers } from "./presentation-peers.ts";
import { MEET_AGENT_SPEECH_USE } from "./speech.ts";

/*
 * Presenting a workspace file in a call, following via Univer operations, and spoken slide/page narration
 * (MA4; AGH-130 to AGH-135; HAT-38 to HAT-41; issue #1017).
 *
 * - Meet owns who presents in each running call: at most one presenter per call, carrying the file, presenter,
 *   start time, latest absolute view state for late joiners and re-syncs, and live narration state.
 * - Both people and the hosting agent use the same capabilities (`meet.present.start`, `.stop`, `.view`, `.get`,
 *   `.narrate`).
 * - View operations are validated strictly (sender is current presenter, whitelisted OPERATION id for that editor
 *   kind, strict schema, byte size limit, and rate limit) before updating the latest view snapshot and calling
 *   `PRESENTATION_COLLAB.publishOperation` (`endpoint.publishTrustedUnitEvent` with `liveshare.operation`).
 * - Spoken narration (`meet.present.narrate`, AGH-133) reads speaker notes first (or a host script, or drafts a
 *   concise explanation from the slide/page content), speaks through MA3 (`meet.agent.say`), and yields immediately
 *   on human barge-in, host hold, slide switch, or stopping the presentation.
 * - Presenting grants no lasting Drive access (AGH-131): `mayViewPresented` grants read-only collaboration access
 *   strictly while the viewer is an admitted participant of a running call presenting that file, and stopping,
 *   replacing, leaving, removing or ending the call immediately revokes access and evicts temporary sessions.
 */

interface ActiveNarration {
  id: string;
  abort: AbortController;
  delegationId: string;
  pageId?: string;
  endedReason?: PresentationNarrationEnd;
}

/** Server-only. A paused checkpoint never leaves the active presentation or its appointment. */
interface Lecture {
  resumeAfterQuestions?: boolean;
  resume?: () => void;
  state: "playing" | "paused";
  delegation: string;
  pages: string[];
  index: number;
  sentence: number;
  language?: string;
  draft?: { hash: string; source: PresentationNarrationSource; text: string };
}

interface ActivePresentation {
  lecture?: Lecture;
  workspace: string;
  call: string;
  /** Title of the meeting/call presenting this file, used for Office history notes (AGH-136). */
  title?: string;
  file: CallPresentation["file"];
  presenter: CallPresentation["presenter"];
  /** True when the host started the presentation or approved showing a non-public file (AGH-131). */
  hostAuthorized: boolean;
  /** True when the presenter explicitly chose view-only mode for this presentation (AGH-137). */
  presenterViewOnly: boolean;
  /** True when view-only mode was active at start (presenter choice or organization policy). */
  viewOnly: boolean;
  since: number;
  view?: PresentationViewState;
  narration?: PresentationNarrationState;
  activeNarration?: ActiveNarration;
  /** Users who accessed this file via temporary presentation view grant during this presentation. */
  viewers: Set<string>;
  /** Token-bucket state for rate-limiting `meet.present.view`. */
  tokens: number;
  lastRefillAt: number;
}

export interface NarrateInput {
  resumeAfterQuestions?: boolean;
  call: string;
  file?: string;
  action?: "narrate" | "stop" | "lecture" | "pause" | "resume";
  pageId?: string;
  pageNumber?: number;
  advance?: boolean;
  script?: string;
  language?: string;
}

export interface NarrateResult {
  narration: PresentationNarrationState;
  text?: string;
  utterance?: string;
  interrupted?: "voice" | "held" | "stopped" | "replaced" | "slide_changed" | "presentation_stopped";
}

export interface PresentationServiceOptions {
  bus?: Bus;
  calls: Calls;
  documents?: () => Documents | undefined;
  authorization?: () => Authorization | undefined;
  collab?: () => PresentationCollab | undefined;
  events?: Events;
  audiences?: () => Audiences | undefined;
  delegations?: () => AgentDelegations | undefined;
  agents?: () => CallAgents | undefined;
  models?: () => ModelService | undefined;
  capabilities?: () => Pick<CapabilityRegistry, "execute"> | undefined;
  callAnswers?: () => CallAgentAnswers | undefined;
  memberships?: Pick<Memberships, "people" | "roles">;
  inForce?: (workspace: string, call: string) => Promise<{ row: AgentAppointmentRecord; delegation: AgentDelegation; meeting?: MeetingRecord } | undefined>;
  /** Optional lazy hook called on first/each use and event so the host module can bind late-starting services. */
  onUse?: () => void;
  throttleMs?(workspace: string): Promise<number>;
  /** Organization policy `meet.present.followerRights` (`"own"` default, or `"view_only"`). */
  followerRights?(workspace: string): Promise<"own" | "view_only">;
  /** Resolves the current human-readable meeting title for a running call (AGH-136). */
  callTitle?(workspace: string, call: string): Promise<string | undefined>;
  available?(context: ExecutionContext): Promise<Availability>;
  now?: () => number;
}

const callKey = (workspace: string, call: string) => `${workspace}\u0000${call}`;
const fileKey = (workspace: string, file: string) => `${workspace}\u0000${file}`;

function snapshotOf(entry: ActivePresentation, orgViewOnly = false): CallPresentation {
  return {
    file: { ...entry.file },
    presenter: { ...entry.presenter },
    since: entry.since,
    ...(entry.viewOnly || orgViewOnly ? { viewOnly: true } : {}),
    ...(entry.view ? { view: { ...entry.view, operations: { ...entry.view.operations } } } : {}),
    ...(entry.narration ? { narration: { ...entry.narration, ...(entry.lecture ? { lecture: entry.lecture.state } : {}) } } : {}),
  };
}

/** Deterministic concise fallback narration when a slide/page has no speaker notes and no chat model is ready. */
function fallbackNarrationText(
  fileName: string,
  kind: PresentableKind,
  page: PresentationPageContent,
  totalPages: number,
  language?: string,
): string {
  const isZh = Boolean(language?.toLowerCase().startsWith("zh"));
  const body = page.text.replace(/\s+/g, " ").trim();
  const title = page.title?.trim();
  if (!body && !title) {
    return isZh
      ? `\u8fd9\u662f\u300a${fileName}\u300b\u7684\u7b2c ${page.number} \u9875\uff0c\u5171 ${totalPages} \u9875\u3002`
      : `This is ${kind === "slide" ? "slide" : kind === "sheet" ? "sheet" : "page"} ${page.number} of ${totalPages} in ${fileName}.`;
  }
  const cleanBody = title && body.startsWith(title) ? body.slice(title.length).trim() : body;
  const parts = isZh
    ? [
        `\u7b2c ${page.number} \u9875${title ? `\uff1a${title}` : ""}\u3002`,
        ...(cleanBody ? [cleanBody] : []),
      ]
    : [
        `${kind === "slide" ? "Slide" : kind === "sheet" ? "Sheet" : "Page"} ${page.number}${title ? `: ${title}` : ""}.`,
        ...(cleanBody ? [cleanBody] : []),
      ];
  return parts.join(" ").slice(0, CALL_AGENT_DEFAULTS.sayCharacters);
}

export function createPresentationService(options: PresentationServiceOptions) {
  const { calls, events } = options;
  const now = options.now ?? Date.now;
  /** Active presentation per `(workspace, call)`. */
  const byCall = new Map<string, ActivePresentation>();
  /** Reverse index `(workspace, file) -> Set<callKey>` for O(1) lookup in `mayViewPresented`. */
  const byFile = new Map<string, Set<string>>();

  const peers = options.bus?.shared ? presentationPeers(options.bus, (workspace, call) => {
    const entry = byCall.get(callKey(workspace, call));
    return entry && snapshotOf(entry);
  }) : undefined;

  const indexAdd = (entry: ActivePresentation) => {
    const ck = callKey(entry.workspace, entry.call);
    byCall.set(ck, entry);
    const fk = fileKey(entry.workspace, entry.file.id);
    let set = byFile.get(fk);
    if (!set) { set = new Set(); byFile.set(fk, set); }
    set.add(ck);
  };

  const indexRemove = (workspace: string, call: string): ActivePresentation | undefined => {
    const ck = callKey(workspace, call);
    const entry = byCall.get(ck);
    if (!entry) return undefined;
    byCall.delete(ck);
    const fk = fileKey(workspace, entry.file.id);
    const set = byFile.get(fk);
    if (set) {
      set.delete(ck);
      if (!set.size) byFile.delete(fk);
    }
    return entry;
  };

  const systemContext = (workspace: string): ExecutionContext => ({
    workspace,
    actor: SYSTEM_ACTOR,
    scopes: [],
    channel: "page",
    requestId: `present-${now()}`,
  });

  async function requireAdmitted(context: ExecutionContext, callId: string): Promise<{ call: CallView; participant: ParticipantView }> {
    const call = await calls.get(context, callId);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    if (callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const participant = await calls.participant(context, callId);
    if (!participant || participant.admission !== "admitted") {
      throw new WorkspaceError("forbidden", "Join the call before presenting or controlling a presentation.");
    }
    return { call, participant };
  }

  /** Verifies that an agent caller holds the call's active, unheld hosting appointment (AX1). */
  async function requireActiveAgentIfAgent(context: ExecutionContext, callId: string): Promise<void> {
    if (!namesAgent(context)) return;
    const current = await options.inForce?.(context.workspace, callId);
    if (!current) throw new WorkspaceError("forbidden", "No hosting agent is appointed to this call.");
    const { delegation } = current;
    const valid =
      appointmentMark(context) === delegation.id &&
      context.actor.agent?.id === delegation.agent.id &&
      context.actor.id === delegation.appointedBy;
    if (!valid) {
      throw new WorkspaceError("forbidden", "Only the call's appointed hosting agent may control this presentation.");
    }
    const place = await options.agents?.()?.get(context.workspace, callId, delegation.id);
    if (!place) throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (place.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot control the presentation.");
  }

  /** Publishes a `meet.presentation.narrated` lifecycle event (metadata only; never speech text, AGH-046). */
  async function emitNarrationEvent(context: ExecutionContext, entry: ActivePresentation, state: PresentationNarrationState) {
    await events?.publish(context, "meet.presentation.narrated", {
      call: entry.call,
      file: entry.file.id,
      active: state.active,
      ...(state.pageId ? { pageId: state.pageId } : {}),
      ...(state.pageNumber !== undefined ? { pageNumber: state.pageNumber } : {}),
      ...(state.totalPages !== undefined ? { totalPages: state.totalPages } : {}),
      ...(state.source ? { source: state.source } : {}),
      ...(state.utterance ? { utterance: state.utterance } : {}),
      ...(state.ended ? { ended: state.ended } : {}),
    }, { subject: entry.call }).catch(() => undefined);
  }

  /** Immediately stops any active narration on `entry` and clears queued agent voice in RTC. */
  async function cancelNarration(
    entry: ActivePresentation,
    reason: PresentationNarrationEnd,
    clearVoice: boolean,
    eventContext?: ExecutionContext,
    pause = reason === "held",
  ): Promise<boolean> {
    const active = entry.activeNarration;
    const wasActive = Boolean(active || entry.narration?.active || entry.lecture);
    // Replace the cursor before yielding. A late completion cannot advance a paused or restarted lecture.
    entry.lecture = pause && entry.lecture && entry.lecture.index < entry.lecture.pages.length ? { ...entry.lecture, state: "paused", resume: undefined } : undefined;
    if (active) {
      entry.activeNarration = undefined;
      active.endedReason = reason;
      active.abort.abort(reason);
    }
    if (wasActive) {
      entry.narration = {
        ...(entry.narration ?? { updatedAt: now() }),
        active: false,
        ended: reason,
        updatedAt: now(),
      };
      if (active && clearVoice) {
        await options.agents?.()?.clear(entry.workspace, entry.call, active.delegationId).catch(() => undefined);
      }
      if (eventContext) {
        await emitNarrationEvent(eventContext, entry, entry.narration);
      }
    }
    return wasActive;
  }

  /** Removes an active presentation, stops narration, evicts temporary viewers immediately, and emits `meet.presentation.stopped`. */
  async function endPresentation(
    context: ExecutionContext,
    workspace: string,
    callId: string,
    reason: "stopped" | "replaced" | "presenter_left" | "call_ended" | "appointment_ended",
  ): Promise<CallPresentation | undefined> {
    const removed = indexRemove(workspace, callId);
    if (!removed) return undefined;
    await cancelNarration(removed, "presentation_stopped", true, context);
    const collab = options.collab?.();
    if (collab) {
      await collab.evictUnauthorized(workspace, removed.file.id).catch(() => undefined);
    }
    await events?.publish(context, "meet.presentation.stopped", {
      call: callId,
      file: removed.file.id,
      presenter: removed.presenter.participant,
      by: context.actor.id,
      reason,
    }, { subject: callId }).catch(() => undefined);
    return snapshotOf(removed);
  }

  function consumeRateLimit(entry: ActivePresentation): boolean {
    const current = now();
    const elapsedSeconds = Math.max(0, (current - entry.lastRefillAt) / 1000);
    entry.tokens = Math.min(
      PRESENTATION_DEFAULTS.rateLimitBurst,
      entry.tokens + elapsedSeconds * PRESENTATION_DEFAULTS.rateLimitPerSecond,
    );
    entry.lastRefillAt = current;
    if (entry.tokens < 1) return false;
    entry.tokens -= 1;
    return true;
  }

  async function start(
    context: ExecutionContext,
    input: { call: string; file: string; takeover?: boolean; viewOnly?: boolean; view?: PresentationViewOperation },
  ): Promise<{ presentation: CallPresentation }> {
    bindLate();
    await requireActiveAgentIfAgent(context, input.call);
    const { call, participant } = await requireAdmitted(context, input.call);
    if (!callAllows(participant.role, "media.publishScreen", call.policy) || participant.stopped.screen) {
      throw new WorkspaceError("forbidden", "This call's rules do not let you present right now.");
    }
    const documents = options.documents?.();
    if (!documents) throw new WorkspaceError("not_configured", "Presenting a workspace file requires the Drive module.");
    const caller = callerOf(context);
    const file = await documents.find(caller, input.file);
    if (!file) throw new WorkspaceError("not_found", "That file is unavailable or has not been shared with you.");
    if (!isPresentableKind(file.kind)) {
      throw new WorkspaceError("invalid_input", `"${file.name}" cannot be presented in a call. Choose a presentation, spreadsheet, document or PDF.`);
    }
    if (file.protected) await documents.protect?.(caller, file.id, "open");

    let initialOp: PresentationViewOperation | undefined;
    if (input.view !== undefined) {
      const checked = validatePresentationOperation(file.kind, file.id, input.view);
      if (!checked.ok) throw new WorkspaceError("invalid_input", checked.reason);
      initialOp = checked.operation;
    }

    const existing = byCall.get(callKey(context.workspace, input.call));
    if (existing && existing.presenter.participant !== participant.id) {
      if (!input.takeover || !hosts(participant.role)) {
        throw new WorkspaceError("conflict", `${existing.presenter.name} is already presenting in this call.`);
      }
      await endPresentation(context, context.workspace, input.call, "replaced");
    } else if (existing) {
      await endPresentation(context, context.workspace, input.call, "replaced");
    }

    // Track whether the host explicitly authorized presenting this file (human host start, or host-approved ask when
    // someone present lacked Drive read access; AGH-131).
    let hostAuthorized = !namesAgent(context);
    if (namesAgent(context)) {
      const audiences = options.audiences?.();
      if (audiences) {
        const check = await readableNow(
          audiences,
          { workspace: context.workspace, type: CALL_RESOURCE, id: input.call },
          [{ workspace: context.workspace, type: "drive.file", id: file.id }],
        );
        hostAuthorized = !check.all;
      }
    }

    const collab = options.collab?.();
    if (collab) await collab.ensureUnit(caller, file.id);

    const followerRightsPolicy = (await options.followerRights?.(context.workspace)) ?? "own";
    const presenterViewOnly = Boolean(input.viewOnly);
    const viewOnly = presenterViewOnly || followerRightsPolicy === "view_only";
    const resolvedTitle = call.title?.trim() || (await options.callTitle?.(context.workspace, input.call).catch(() => undefined))?.trim();

    const startedAt = now();
    const entry: ActivePresentation = {
      workspace: context.workspace,
      call: input.call,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      file: { id: file.id, name: file.name, kind: file.kind },
      presenter: {
        participant: participant.id,
        user: participant.user.id,
        name: participant.user.name,
        ...(participant.kind ? { kind: participant.kind } : {}),
      },
      hostAuthorized,
      presenterViewOnly,
      viewOnly,
      since: startedAt,
      ...(initialOp ? { view: applyPresentationOperation(undefined, initialOp, startedAt) } : {}),
      viewers: new Set(),
      tokens: PRESENTATION_DEFAULTS.rateLimitBurst,
      lastRefillAt: startedAt,
    };
    indexAdd(entry);

    await events?.publish(context, "meet.presentation.started", {
      call: input.call,
      file: file.id,
      kind: file.kind,
      presenter: participant.id,
      by: context.actor.id,
    }, { subject: input.call });

    if (initialOp && collab) {
      await collab.publishOperation({
        unitID: file.id,
        memberID: participant.id,
        userID: participant.user.id,
        presenter: participant.id,
        operation: initialOp,
      });
    }

    return { presentation: snapshotOf(entry) };
  }

  async function stop(
    context: ExecutionContext,
    input: { call: string },
  ): Promise<{ stopped: boolean; presentation?: CallPresentation }> {
    bindLate();
    await requireActiveAgentIfAgent(context, input.call);
    const { participant } = await requireAdmitted(context, input.call);
    const existing = byCall.get(callKey(context.workspace, input.call));
    if (!existing) return { stopped: false };
    if (existing.presenter.participant !== participant.id && !hosts(participant.role)) {
      throw new WorkspaceError("forbidden", "Only the current presenter or a host can stop this presentation.");
    }
    const presentation = await endPresentation(context, context.workspace, input.call, "stopped");
    return { stopped: Boolean(presentation), ...(presentation ? { presentation } : {}) };
  }

  async function view(
    context: ExecutionContext,
    input: { call: string; file: string; operation: PresentationViewOperation; initial?: boolean; memberID?: string },
  ): Promise<{ view: PresentationViewState }> {
    bindLate();
    await requireActiveAgentIfAgent(context, input.call);
    const { participant } = await requireAdmitted(context, input.call);
    const existing = byCall.get(callKey(context.workspace, input.call));
    if (!existing || existing.file.id !== input.file) {
      throw new WorkspaceError("conflict", "That file is not currently presented in this call.");
    }
    if (existing.presenter.participant !== participant.id) {
      throw new WorkspaceError("forbidden", "Only the current presenter can control the presentation view.");
    }
    const checked = validatePresentationOperation(existing.file.kind, existing.file.id, input.operation);
    if (!checked.ok) throw new WorkspaceError("invalid_input", checked.reason);
    if (!consumeRateLimit(existing)) {
      throw new WorkspaceError("rate_limited", "Too many presentation view updates. Wait a moment and try again.");
    }
    // The editor can finish mounting after a lecture has already advanced the shared position.
    if (input.initial && existing.view) return { view: { ...existing.view, operations: { ...existing.view.operations } } };
    const prevPageId = activePresentationPageId(existing.file.kind, existing.view);
    const nextPageId = pageSwitchTarget(checked.operation);
    const leavingPlayback = checked.operation.id === "slide.operation.set-active-slide"
      && existing.view?.operations["slide.operation.presentation.go-to-slide"];
    if (leavingPlayback || (nextPageId && nextPageId !== prevPageId && (existing.lecture || (existing.activeNarration && existing.activeNarration.pageId !== nextPageId)))) {
      // Switching to another slide/page immediately yields the previous slide's narration (AGH-133).
      await cancelNarration(existing, "slide_changed", true, context);
    }
    existing.view = applyPresentationOperation(existing.view, checked.operation, now());
    const collab = options.collab?.();
    if (collab) {
      await collab.publishOperation({
        unitID: existing.file.id,
        memberID: input.memberID ?? existing.presenter.participant,
        userID: existing.presenter.user,
        presenter: existing.presenter.participant,
        operation: checked.operation,
      });
    }
    return { view: { ...existing.view, operations: { ...existing.view.operations } } };
  }

  async function effectiveRightsFor(
    context: ExecutionContext,
    entry: ActivePresentation,
    followerRightsPolicy: "own" | "view_only",
  ): Promise<PresentationEffectiveRights> {
    const documents = options.documents?.();
    const hasAccount = context.actor.kind === "person" && Boolean(context.actor.id);
    const caps = hasAccount && documents?.capabilities
      ? await documents.capabilities(callerOf(context), entry.file.id).catch(() => undefined)
      : undefined;
    if (caps?.canRead) {
      const explained = await options.authorization?.()?.explain(context, {
        workspace: context.workspace,
        type: "drive.file",
        id: entry.file.id,
      }).catch(() => undefined);
      const role: PresentationEffectiveRights["role"] = explained?.role ?? (
        caps.canManageAccess ? "manager"
          : caps.canEdit ? "editor"
          : caps.canComment ? "commenter"
          : "viewer"
      );
      const isPresenter = entry.presenter.user === context.actor.id;
      const viewOnlyReason: "organization" | "presenter" | undefined = !isPresenter
        ? (followerRightsPolicy === "view_only"
            ? "organization"
            : entry.presenterViewOnly
              ? "presenter"
              : undefined)
        : undefined;
      return {
        access: "own",
        role,
        canEdit: viewOnlyReason ? false : Boolean(caps.canEdit),
        canComment: viewOnlyReason ? false : Boolean(caps.canComment),
        canCopy: Boolean(caps.canCopy),
        canPrint: Boolean(caps.canPrint),
        canDownload: Boolean(caps.canDownload),
        canViewHistory: Boolean(caps.canReadHistory),
        ...(viewOnlyReason ? { viewOnlyReason } : {}),
      };
    }
    return {
      access: "temporary",
      role: "viewer",
      canEdit: false,
      canComment: false,
      canCopy: false,
      canPrint: false,
      canDownload: false,
      canViewHistory: false,
      viewOnlyReason: "temporary",
    };
  }

  async function get(
    context: ExecutionContext,
    input: { call: string },
  ): Promise<{
    presentation?: CallPresentation;
    throttleMs: number;
    effectiveRights?: PresentationEffectiveRights;
    followerRightsPolicy: "own" | "view_only";
  }> {
    bindLate();
    const call = await calls.get(context, input.call);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    const existing = callOver(call.state) ? undefined : byCall.get(callKey(context.workspace, input.call));
    const [throttleMs, followerRightsPolicy] = await Promise.all([
      options.throttleMs?.(context.workspace).then((v) => v ?? PRESENTATION_DEFAULTS.throttleMs) ?? Promise.resolve(PRESENTATION_DEFAULTS.throttleMs),
      options.followerRights?.(context.workspace).then((v) => v ?? "own") ?? Promise.resolve<"own" | "view_only">("own"),
    ]);
    if (!existing) {
      if (peers && !callOver(call.state) && (await calls.participant(context, input.call))?.admission === "admitted") {
        const remote = await peers.read(context.workspace, input.call);
        if (remote) {
          // A peer can report a slide, but cannot issue the owning API's temporary grant.
          const presentation = followerRightsPolicy === "view_only" ? { ...remote, viewOnly: true } : remote;
          return { presentation, throttleMs, followerRightsPolicy };
        }
      }
      return { throttleMs, followerRightsPolicy };
    }
    const effectiveRights = await effectiveRightsFor(context, existing, followerRightsPolicy);
    return {
      presentation: snapshotOf(existing, followerRightsPolicy === "view_only"),
      throttleMs,
      effectiveRights,
      followerRightsPolicy,
    };
  }

  /** Whether spoken narration is available for this organization right now (requires call voice + speech model). */
  async function narrateAvailability(context: ExecutionContext): Promise<Availability> {
    if (options.available) {
      const base = await options.available(context);
      if (base.state !== "ready") return base;
    }
    const agents = options.agents?.();
    if (!agents) return { state: "not_configured", reason: "Calls are not installed, so an agent cannot narrate a presentation." };
    const speaking = await agents.speakingAvailable?.(context);
    if (speaking && speaking.state !== "ready") return speaking;
    const models = options.models?.();
    if (!models) return { state: "not_configured", reason: "Spoken presentation narration needs the models module." };
    return models.available(MEET_AGENT_SPEECH_USE, context);
  }

  // The HTTP request starts the lecture. A browser reconnect reads its progress from the call snapshot.
  // Re-enter narration for every page so a changed appointment, file grant or hold still takes effect.
  async function runLecture(context: ExecutionContext, entry: ActivePresentation, lecture: Lecture) {
    try {
      while (entry.lecture === lecture && lecture.index < lecture.pages.length) {
        const result = await narrate(context, {
          call: entry.call, pageId: lecture.pages[lecture.index], language: lecture.language,
        }, undefined, lecture);
        if (entry.lecture !== lecture) return;
        if (result.interrupted === "voice" && lecture.resumeAfterQuestions) {
          // Bind consent to this exact interruption. Re-enter narration under the original host
          // so every page and sentence checks the live appointment and file access again.
          lecture.resume = () => {
            if (byCall.get(callKey(entry.workspace, entry.call)) !== entry || entry.lecture !== lecture ||
                lecture.state !== "paused" || entry.narration?.ended !== "barge_in" || entry.activeNarration) return;
            const next: Lecture = { ...lecture, state: "playing", resume: undefined };
            entry.lecture = next;
            void runLecture({ ...context, requestId: randomUUID() }, entry, next);
          };
        }
        if (result.interrupted) return;
      }
    } catch {
      // A failed delivery is not proof of playback. Keep the unfinished sentence for explicit resume.
    } finally {
      if (entry.lecture === lecture) {
        if (lecture.index === lecture.pages.length) entry.lecture = undefined;
        else lecture.state = "paused";
        entry.narration = { ...entry.narration, active: false, updatedAt: now() };
        await emitNarrationEvent(context, entry, entry.narration);
      }
    }
  }

  /** Narrate one page via the existing appointment and speech pipeline (MA4, AGH-133, HAT-39). */
  async function narrate(
    context: ExecutionContext,
    input: NarrateInput,
    signal?: AbortSignal,
    lecture?: Lecture,
  ): Promise<NarrateResult> {
    bindLate();
    const call = await calls.get(context, input.call);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    if (callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");

    const entry = byCall.get(callKey(context.workspace, input.call));
    if (!entry) throw new WorkspaceError("conflict", "No file is currently being presented in this call.");
    if (input.file && input.file !== entry.file.id) throw new WorkspaceError("conflict", "The presented file changed.");

    const current = await options.inForce?.(context.workspace, input.call);
    if (!current) throw new WorkspaceError("not_found", "No hosting agent is appointed to this call.");
    const { row, delegation, meeting } = current;

    const isAppointedAgent =
      appointmentMark(context) === delegation.id &&
      context.actor.agent?.id === delegation.agent.id &&
      context.actor.id === delegation.appointedBy;
    const isAppointer = personInPerson(context) && context.actor.id === delegation.appointedBy;
    const participant = await calls.participant(context, input.call);
    const isHostInPerson = personInPerson(context) && Boolean(participant && participant.admission === "admitted" && hosts(participant.role));

    const action = input.action ?? "narrate";
    if (action === "stop" || action === "pause") {
      if (!isAppointedAgent && !isAppointer && !isHostInPerson) {
        throw new WorkspaceError("forbidden", "Only the appointed hosting agent or a host acting in person may stop narration.");
      }
      if (action === "pause" && !entry.lecture) throw new WorkspaceError("conflict", "No lecture is in progress.");
      const had = await cancelNarration(entry, "stopped", true, context, action === "pause");
      if (!had) {
        entry.narration = {
          ...(entry.narration ?? { updatedAt: now() }),
          active: false,
          ended: "stopped",
          updatedAt: now(),
        };
      }
      return { narration: snapshotOf(entry).narration! };
    }

    if (!isAppointedAgent && !isAppointer) {
      throw new WorkspaceError("forbidden", "Only the appointed hosting agent or the host who appointed it may narrate this presentation.");
    }

    const continuous = action === "lecture" || action === "resume" || !!lecture;
    if (continuous && (!isAppointer || participant?.admission !== "admitted")) {
      throw new WorkspaceError("forbidden", "Only the host who appointed this agent can start or resume a lecture in person.");
    }
    if (continuous && input.script !== undefined) throw new WorkspaceError("invalid_input", "Custom scripts are for single-page narration.");
    if (action === "resume" && (input.pageId || input.pageNumber || input.advance || input.language)) {
      throw new WorkspaceError("invalid_input", "Resume uses the existing lecture's page and language.");
    }
    const presentedByAgentOrAppointer =
      (entry.presenter.kind === "agent" && entry.presenter.user === delegation.agent.id) ||
      entry.presenter.user === delegation.appointedBy;
    if (!presentedByAgentOrAppointer) {
      throw new WorkspaceError("forbidden", "Only a presentation led by the hosting agent or the host who appointed it can be narrated.");
    }

    const agents = options.agents?.();
    if (!agents) throw new WorkspaceError("not_configured", "Calls are not installed, so an agent cannot narrate a presentation.");
    const place = await agents.get(context.workspace, input.call, delegation.id);
    if (!place) throw new WorkspaceError("not_found", "This agent is not in the call.");
    if (place.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot narrate.");

    // Graceful degradation: refuse cleanly with the exact reason when speech synthesis is not configured/enabled,
    // without disturbing the visual presentation.
    const avail = await narrateAvailability(context);
    if (avail.state !== "ready") {
      throw new WorkspaceError(avail.state, avail.reason ?? "Spoken presentation narration is unavailable right now.");
    }

    // AX2 audience safety: when the agent started presenting unasked under "everyone present may read", re-verify
    // everyone currently present may still read the file unless the host explicitly invokes narration in person.
    if (!entry.hostAuthorized && !isAppointer) {
      const audiences = options.audiences?.();
      if (!audiences) {
        throw new WorkspaceError("forbidden", "The audience service is unavailable, so presentation access cannot be checked.");
      }
      const check = await readableNow(
        audiences,
        { workspace: context.workspace, type: CALL_RESOURCE, id: input.call },
        [{ workspace: context.workspace, type: "drive.file", id: entry.file.id }],
      );
      if (!check.all) {
        throw new WorkspaceError("forbidden", "Not everyone present in this call may read this file.");
      }
    }

    const collab = options.collab?.();
    if (!collab?.readPages) {
      throw new WorkspaceError("not_configured", "Reading presentation content for narration requires the Office collaboration service.");
    }
    const registry = options.capabilities?.();
    if (!registry) {
      throw new WorkspaceError("not_configured", "Capability pipeline is unavailable for spoken narration.");
    }

    // Build the appointer's context for Drive/Office content reading and model calls (never grants Drive access to others).
    let hostName = context.actor.name;
    let hostRole = context.role;
    if (!isAppointer && options.memberships) {
      const [roles, people] = await Promise.all([
        options.memberships.roles?.(context.workspace, [delegation.appointedBy]).catch(() => undefined),
        options.memberships.people(context.workspace, [delegation.appointedBy]).catch(() => []),
      ]);
      hostRole = roles?.get(delegation.appointedBy) ?? hostRole ?? "member";
      hostName = people?.[0]?.name ?? hostName;
    }
    const appointerContext: ExecutionContext = isAppointer
      ? context
      : {
          workspace: context.workspace,
          ...(hostRole ? { role: hostRole } : {}),
          actor: { id: delegation.appointedBy, name: hostName, kind: "person" },
          scopes: ["read"],
          channel: context.channel,
          requestId: randomUUID(),
          ...(context.localization ? { localization: context.localization } : {}),
        };

    const doc = await collab.readPages(callerOf(appointerContext), entry.file.id);
    if (!doc || !doc.pages.length) {
      throw new WorkspaceError("not_found", "This presented file has no slides or pages to narrate.");
    }

    // Resolve target slide/page from explicit input, `advance`, or the presentation's active view state.
    const currentPageId = activePresentationPageId(entry.file.kind, entry.view);
    const currentIndex = currentPageId ? Math.max(0, doc.pages.findIndex((p) => p.id === currentPageId)) : 0;
    let targetIndex = currentIndex;
    if (input.pageId !== undefined) {
      const found = doc.pages.findIndex((p) => p.id === input.pageId);
      if (found < 0) throw new WorkspaceError("not_found", `Slide or page "${input.pageId}" was not found in this presentation.`);
      targetIndex = found;
    } else if (input.pageNumber !== undefined) {
      if (input.pageNumber < 1 || input.pageNumber > doc.pages.length) {
        throw new WorkspaceError("invalid_input", `Choose a page number from 1 to ${doc.pages.length}.`);
      }
      targetIndex = input.pageNumber - 1;
    } else if (input.advance) {
      if (currentIndex + 1 >= doc.pages.length) {
        throw new WorkspaceError("invalid_input", "Already on the last slide or page of this presentation.");
      }
      targetIndex = currentIndex + 1;
    }

    const page = doc.pages[targetIndex];
    const totalPages = doc.pages.length;

    function checkCurrent() {
      signal?.throwIfAborted();
      if (byCall.get(callKey(context.workspace, input.call)) !== entry ||
          (lecture && (entry?.lecture !== lecture || lecture.delegation !== delegation.id))) {
        throw new WorkspaceError("conflict", "This presentation or lecture has ended.");
      }
    }
    checkCurrent();
    if (action === "lecture" || action === "resume") {
      const previous = entry.lecture;
      if (entry.activeNarration || previous?.state === "playing") throw new WorkspaceError("conflict", "Stop the active narration first.");
      if (action === "resume" && (!previous || previous.delegation !== delegation.id)) {
        throw new WorkspaceError("conflict", "No paused lecture is available.");
      }
      const next: Lecture = action === "resume" && previous
        ? { ...previous, state: "playing", resume: undefined }
        : { state: "playing", delegation: delegation.id, pages: doc.pages.slice(targetIndex).map(p => p.id),
            index: 0, sentence: 0, language: input.language, resumeAfterQuestions: input.resumeAfterQuestions };
      entry.lecture = next;
      entry.narration = { active: true, pageId: next.pages[next.index], totalPages, updatedAt: now() };
      const narration = snapshotOf(entry).narration!;
      void runLecture(context, entry, next);
      return { narration };
    }

    if (!lecture && (entry.activeNarration || entry.lecture)) {
      await cancelNarration(entry, page.id !== currentPageId ? "slide_changed" : "stopped", true);
    }

    // If navigating to a different slide/sheet/PDF page, broadcast the whitelisted Univer view operation first so
    // every follower sees the target slide/page as the narration begins (AGH-130, AGH-132).
    const playing = entry.view?.operations["slide.operation.presentation.go-to-slide"];
    const playSlide = entry.file.kind === "slide" && (lecture || playing);
    if (page.id !== currentPageId || (playSlide && !playing)) {
      const navOp = playSlide
        ? { id: "slide.operation.presentation.go-to-slide", params: { slideId: page.id } }
        : navigationOperationForPage(entry.file.kind, entry.file.id, page.id);
      if (navOp) {
        const checked = validatePresentationOperation(entry.file.kind, entry.file.id, navOp);
        if (checked.ok) {
          entry.view = applyPresentationOperation(entry.view, checked.operation, now());
          await collab.publishOperation({
            unitID: entry.file.id,
            memberID: entry.presenter.participant,
            userID: entry.presenter.user,
            presenter: entry.presenter.participant,
            operation: checked.operation,
          });
        }
      }
    }

    checkCurrent();
    if (!lecture && entry.lecture) throw new WorkspaceError("conflict", "A lecture has started.");
    const narrationId = randomUUID();
    const narrationAbort = new AbortController();
    const activeRun: ActiveNarration = {
      id: narrationId,
      abort: narrationAbort,
      delegationId: delegation.id,
      pageId: page.id,
    };
    // Re-cancel any concurrent narration that entered while awaiting `publishOperation`, with NO `await` before assigning `activeRun`.
    const superseded = entry.activeNarration;
    if (superseded) {
      superseded.endedReason = page.id !== superseded.pageId ? "slide_changed" : "stopped";
      superseded.abort.abort(superseded.endedReason);
      void options.agents?.()?.clear(entry.workspace, entry.call, superseded.delegationId).catch(() => undefined);
    }
    entry.activeNarration = activeRun;
    const combinedSignal = signal ? AbortSignal.any([signal, narrationAbort.signal]) : narrationAbort.signal;

    const language = input.language ?? row.settings.language ?? meeting?.languages?.caption ?? meeting?.languages?.transcription;
    let source: PresentationNarrationSource;
    let text: string;
    const hash = lecture ? createHash("sha256").update(JSON.stringify([page, language])).digest("hex") : "";
    if (lecture?.draft && lecture.draft.hash !== hash) {
      lecture.draft = undefined;
      lecture.sentence = 0;
    }
    if (lecture?.draft) {
      ({ source, text } = lecture.draft);
    } else if (input.script?.trim()) {
      source = "script";
      text = input.script.trim().slice(0, CALL_AGENT_DEFAULTS.sayCharacters);
    } else if (page.notes?.trim()) {
      source = "notes";
      text = page.notes.trim().slice(0, CALL_AGENT_DEFAULTS.sayCharacters);
    } else {
      source = "generated";
      const drafted = await options.callAnswers?.()?.draftNarration?.({
        appointer: appointerContext,
        fileName: doc.name,
        fileKind: doc.kind,
        pageNumber: page.number,
        totalPages,
        ...(page.title ? { title: page.title } : {}),
        text: page.text,
        ...(language ? { language } : {}),
      }, combinedSignal).catch(() => undefined);
      text = (drafted?.trim() || fallbackNarrationText(doc.name, doc.kind, page, totalPages, language))
        .slice(0, CALL_AGENT_DEFAULTS.sayCharacters);
    }

    // If cancelled while drafting (caller abort, host held, presentation stopped, slide changed, or superseded), yield cleanly without speaking.
    if (combinedSignal.aborted || entry.activeNarration !== activeRun || byCall.get(callKey(context.workspace, input.call)) !== entry) {
      if (entry.activeNarration === activeRun) entry.activeNarration = undefined;
      const reason = activeRun.endedReason ?? "stopped";
      const state: PresentationNarrationState = {
        active: false,
        pageId: page.id,
        pageNumber: page.number,
        totalPages,
        source,
        ended: reason,
        updatedAt: now(),
      };
      if (byCall.get(callKey(context.workspace, input.call)) === entry && !entry.activeNarration && entry.lecture === lecture) {
        entry.narration = state;
      }
      return { narration: state, interrupted: reason === "barge_in" ? "voice" : reason === "completed" ? "stopped" : reason };
    }

    entry.narration = {
      active: true,
      pageId: page.id,
      pageNumber: page.number,
      totalPages,
      source,
      updatedAt: now(),
    };
    await emitNarrationEvent(context, entry, entry.narration);

    if (combinedSignal.aborted || entry.activeNarration !== activeRun || byCall.get(callKey(context.workspace, input.call)) !== entry) {
      if (entry.activeNarration === activeRun) entry.activeNarration = undefined;
      const reason = activeRun.endedReason ?? "stopped";
      const state: PresentationNarrationState = {
        active: false,
        pageId: page.id,
        pageNumber: page.number,
        totalPages,
        source,
        ended: reason,
        updatedAt: now(),
      };
      if (byCall.get(callKey(context.workspace, input.call)) === entry && !entry.activeNarration && entry.lecture === lecture) {
        entry.narration = state;
      }
      return { narration: state, interrupted: reason === "barge_in" ? "voice" : reason === "completed" ? "stopped" : reason };
    }

    // Execute `meet.agent.say` through the capability pipeline under the AX1 appointment mark so delegation lists
    // (`free`/`ask`/`never`), speech synthesis, AI captions, barge-in, and `AUDIT_LOG` apply uniformly.
    const sayContext = isAppointedAgent
      ? carryAppointment(context, { ...context, requestId: randomUUID() })
      : (() => {
          const marked = withAppointment({
            ...appointerContext,
            actor: {
              id: delegation.appointedBy,
              name: hostName,
              kind: "person",
              agent: { id: delegation.agent.id, name: delegation.agent.name },
            },
            scopes: ["read", "write"],
            channel: "page",
          }, delegation);
          return carryAppointment(marked, {
            ...marked,
            requestId: randomUUID(),
            correlationId: context.correlationId ?? context.requestId,
          });
        })();

    let said: { utterance: string; playedMs?: number; interrupted?: "voice" | "held" | "stopped" | "replaced" };
    try {
      if (lecture) lecture.draft = { hash, source, text };
      const sentences = lecture
        ? Array.from(new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text), part => part.segment.trim()).filter(Boolean)
        : [text];
      let index = lecture?.sentence ?? 0;
      do {
        combinedSignal.throwIfAborted();
        checkCurrent();
        said = await registry.execute("meet.agent.say", {
          call: input.call,
          text: sentences[index],
          interrupt: true,
          ...(!entry.hostAuthorized && !isAppointer
            ? { sources: [{ workspace: context.workspace, type: "drive.file", id: entry.file.id }] }
            : {}),
          ...(language ? { language } : {}),
        }, carryAppointment(sayContext, { ...sayContext, requestId: randomUUID() }), combinedSignal) as typeof said;
        if (said.interrupted || combinedSignal.aborted || !lecture) break;
        if (said.playedMs === 0) throw new WorkspaceError("unavailable", "Lecture audio did not play.");
        lecture.sentence = ++index;
      } while (index < sentences.length);
    } catch (error) {
      // Stopping during synthesis can cancel the provider before RTC has an utterance.
      // The control already published the final state. Do not report that as a failed call.
      if (narrationAbort.signal.aborted && activeRun.endedReason) {
        const ended = activeRun.endedReason;
        return {
          narration: { active: false, pageId: page.id, pageNumber: page.number, totalPages, source, ended, updatedAt: now() },
          interrupted: ended === "barge_in" ? "voice" : ended === "completed" ? undefined : ended,
        };
      }
      if (entry.activeNarration === activeRun) {
        entry.activeNarration = undefined;
        const reason = activeRun.endedReason ?? (narrationAbort.signal.aborted ? "stopped" : undefined);
        entry.narration = {
          active: false,
          pageId: page.id,
          pageNumber: page.number,
          totalPages,
          source,
          ...(reason ? { ended: reason } : {}),
          updatedAt: now(),
        };
        await emitNarrationEvent(context, entry, entry.narration);
      }
      throw error;
    }

    const cancelledReason = activeRun.endedReason;
    let ended: PresentationNarrationEnd = "completed";
    let interrupted: NarrateResult["interrupted"];
    if (cancelledReason) {
      ended = cancelledReason;
      interrupted = cancelledReason === "barge_in" ? "voice" : cancelledReason === "completed" ? undefined : cancelledReason;
    } else if (said.interrupted) {
      interrupted = said.interrupted;
      ended = said.interrupted === "voice"
        ? "barge_in"
        : said.interrupted === "held"
          ? "held"
          : "stopped";
    }

    // Commit completion before publishing it. A pause while the event is in flight resumes on the next page.
    if (lecture && entry.lecture === lecture && ended === "completed") {
      lecture.index++;
      lecture.sentence = 0;
      lecture.draft = undefined;
    }
    const finalState: PresentationNarrationState = {
      active: false,
      pageId: page.id,
      pageNumber: page.number,
      totalPages,
      source,
      utterance: said.utterance,
      ended,
      updatedAt: now(),
    };

    if (entry.activeNarration === activeRun) {
      entry.activeNarration = undefined;
    }
    if (byCall.get(callKey(context.workspace, input.call)) === entry && !entry.activeNarration && entry.lecture === lecture) {
      entry.narration = finalState;
      await emitNarrationEvent(context, entry, finalState);
    }

    return {
      narration: finalState,
      text,
      utterance: said.utterance,
      ...(interrupted ? { interrupted } : {}),
    };
  }

  /* ---- Port for RTC (CallView.presenting) and Office (temporary presentation view grant) ---- */
  const port: CallPresentations = {
    afterQuestion(workspace, call, delegation) {
      const lecture = byCall.get(callKey(workspace, call))?.lecture;
      if (lecture?.delegation === delegation && lecture.state === "paused") return lecture.resume;
    },
    get(workspace, call) {
      const entry = byCall.get(callKey(workspace, call));
      return entry ? snapshotOf(entry) : undefined;
    },
    async mayViewPresented(context, fileId) {
      const callKeys = byFile.get(fileKey(context.workspace, fileId));
      if (!callKeys || !callKeys.size) return false;
      for (const ck of callKeys) {
        const entry = byCall.get(ck);
        if (!entry) continue;
        const call = await calls.get(context, entry.call).catch(() => undefined);
        if (!call || callOver(call.state)) continue;
        const participant = await calls.participant(context, entry.call).catch(() => undefined);
        if (participant?.admission === "admitted") {
          entry.viewers.add(context.actor.id);
          return true;
        }
      }
      return false;
    },
    async activeMeetingTitle(workspace, userId, fileId) {
      const callKeys = byFile.get(fileKey(workspace, fileId));
      if (!callKeys || !callKeys.size) return undefined;
      for (const ck of callKeys) {
        const entry = byCall.get(ck);
        if (!entry) continue;
        const list = await calls.participants?.(workspace, entry.call).catch(() => undefined);
        if (list) {
          if (!list.some((p) => p.admission === "admitted" && p.user.id === userId)) continue;
        } else {
          const userCtx: ExecutionContext = {
            workspace,
            actor: { id: userId, name: userId, kind: "person" },
            scopes: ["read"],
            channel: "page",
            requestId: `present-title-${now()}`,
          };
          const call = await calls.get(userCtx, entry.call).catch(() => undefined);
          if (!call || callOver(call.state)) continue;
          const participant = await calls.participant(userCtx, entry.call).catch(() => undefined);
          if (participant?.admission !== "admitted") continue;
        }
        const fresh = await options.callTitle?.(workspace, entry.call).catch(() => undefined);
        const title = fresh?.trim() || entry.title?.trim();
        return title || "Meeting";
      }
      return undefined;
    },
  };

  /* ---- Lifecycle cleanup: call ended, presenter/viewer left or removed, agent held/stopped/appointment ended ---- */
  function onDelegationEnded(delegation: { workspace: string; place: { type: string; id: string }; agent: { id: string } }) {
    if (delegation.place.type !== "rtc.call") return;
    const entry = byCall.get(callKey(delegation.workspace, delegation.place.id));
    if (!entry) return;
    if (entry.presenter.kind === "agent" && entry.presenter.user === delegation.agent.id) {
      void endPresentation(systemContext(delegation.workspace), delegation.workspace, delegation.place.id, "appointment_ended");
    } else if (entry.activeNarration || entry.lecture) {
      void cancelNarration(entry, "stopped", true, systemContext(delegation.workspace));
    }
  }

  // `identity` (providing AGENT_DELEGATIONS and HOST_ACTS) may start after `meet`: bind lazily and idempotently.
  let boundDelegations: AgentDelegations | undefined;
  let stopDelegations: (() => void) | undefined;
  let boundHostActs: HostActs | undefined;
  function bindLate() {
    options.onUse?.();
    const found = options.delegations?.();
    if (found && found !== boundDelegations) {
      boundDelegations = found;
      stopDelegations?.();
      stopDelegations = found.onEnd(onDelegationEnded);
    }
  }

  const stopListening = events?.listen((event) => {
    bindLate();
    const data = event.data as { call?: string; participant?: string; user?: string; held?: boolean } | undefined;
    const callId = typeof data?.call === "string" ? data.call : typeof event.subject === "string" ? event.subject : undefined;
    if (!callId) return;
    const entry = byCall.get(callKey(event.workspace, callId));
    if (!entry) return;
    if (event.type === "rtc.call.ended") {
      void endPresentation(systemContext(event.workspace), event.workspace, callId, "call_ended");
    } else if (event.type === "meet.agent.held" && data?.held) {
      void cancelNarration(entry, "held", true, systemContext(event.workspace));
    } else if (event.type === "meet.agent.stopped") {
      if (entry.activeNarration || entry.lecture) void cancelNarration(entry, "stopped", true, systemContext(event.workspace));
    } else if (event.type === "rtc.participant.left" || event.type === "rtc.participant.removed") {
      if (data?.participant === entry.presenter.participant) {
        void endPresentation(systemContext(event.workspace), event.workspace, callId, "presenter_left");
      } else if (typeof data?.user === "string") {
        // Viewer left or was removed: immediately revoke and evict their temporary session (AGH-131).
        entry.viewers.delete(data.user);
        void options.collab?.()?.evictUnauthorized(event.workspace, entry.file.id, [data.user]).catch(() => undefined);
      }
    }
  });

  /* ---- Host acts for appointed hosting agents (AGH-130, AGH-131, AGH-132, AGH-133) ---- */
  function registerHostActs(hostActs: HostActs) {
    if (hostActs === boundHostActs) return;
    boundHostActs = hostActs;
    const callPlace = (input: Readonly<Record<string, unknown>>) =>
      typeof input.call === "string" ? { type: "rtc.call" as const, id: input.call } : undefined;
    const acts: HostAct[] = [
      {
        capability: "meet.present.start",
        role: "host",
        starts: "ask",
        most: "free",
        guarded: "A file every participant present may read is presented at once; otherwise the host is asked first (AGH-131).",
        placeOf: callPlace,
        when: "Present a workspace presentation, spreadsheet, document or PDF to the call so everyone follows via editor operations.",
        async guard(input, context) {
          const audiences = options.audiences?.();
          if (!audiences || typeof input.call !== "string" || typeof input.file !== "string") return "ask";
          const check = await readableNow(
            audiences,
            { workspace: context.workspace, type: "rtc.call", id: input.call },
            [{ workspace: context.workspace, type: "drive.file", id: input.file }],
          );
          return check.all ? "free" : "ask";
        },
      },
      {
        capability: "meet.present.view",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Navigate to a slide, sheet, scroll position, zoom or pointer while presenting a file in the call.",
      },
      {
        capability: "meet.present.stop",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Stop presenting the current file in the call.",
      },
      {
        capability: "meet.present.narrate",
        role: "host",
        starts: "free",
        most: "free",
        placeOf: callPlace,
        when: "Explain the current (or next) slide or page of the presented file aloud from speaker notes or content, or stop active narration.",
      },
    ];
    for (const act of acts) hostActs.register(act);
  }

  const wrap = <I, O>(
    definition: Capability<I, O>["definition"],
    run: Capability<I, O>["run"],
    availability: Capability<I, O>["availability"] = options.available,
  ): Capability => ({
    definition,
    ...(availability ? { availability } : {}),
    run,
  }) as unknown as Capability;

  const capabilities: Capability[] = [
    wrap(presentationCapabilities.start, (input, context) => start(context, input as Parameters<typeof start>[1])),
    wrap(presentationCapabilities.stop, (input, context) => stop(context, input as Parameters<typeof stop>[1])),
    wrap(presentationCapabilities.view, (input, context) => view(context, input as Parameters<typeof view>[1])),
    wrap(presentationCapabilities.get, (input, context) => get(context, input as Parameters<typeof get>[1])),
    wrap(presentationCapabilities.narrate, (input, context, signal) => narrate(context, input as NarrateInput, signal), narrateAvailability),
  ];

  return {
    port,
    capabilities,
    registerHostActs,
    onDelegationEnded,
    start,
    stop,
    view,
    get,
    narrate,
    close() {
      peers?.close();
      stopListening?.();
      stopDelegations?.();
      stopDelegations = undefined;
      boundDelegations = undefined;
      boundHostActs = undefined;
      for (const entry of byCall.values()) {
        entry.lecture = undefined;
        entry.activeNarration?.abort.abort("stopped");
      }
      byCall.clear();
      byFile.clear();
    },
  };
}
