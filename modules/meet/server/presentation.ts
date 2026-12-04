import { callAllows, callOver, hosts, type CallView, type ParticipantView } from "@open-workspace/core/call";
import {
  applyPresentationOperation, isPresentableKind, PRESENTATION_DEFAULTS, presentationCapabilities,
  validatePresentationOperation, type CallPresentation, type PresentationViewOperation, type PresentationViewState,
} from "@open-workspace/core/call-presentation";
import type { Availability } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AgentDelegations, HostAct, HostActs } from "@open-workspace/server-core/agent-delegations";
import { readableNow, type Audiences } from "@open-workspace/server-core/audiences";
import type { CallPresentations, PresentationCollab } from "@open-workspace/server-core/call-presentations";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";

/*
 * Presenting a workspace file in a call (MA4; AGH-130 to AGH-135; issue #1017).
 *
 * - Meet owns who presents in each running call: at most one presenter per call, carrying the file, presenter,
 *   start time and latest absolute view state for late joiners and re-syncs.
 * - Both people and the hosting agent use the same capabilities (`meet.present.start`, `.stop`, `.view`, `.get`).
 * - View operations are validated strictly (sender is current presenter, whitelisted OPERATION id for that editor
 *   kind, strict schema, byte size limit, and rate limit) before updating the latest view snapshot and calling
 *   `PRESENTATION_COLLAB.publishOperation` (`endpoint.publishTrustedUnitEvent` with `liveshare.operation`).
 * - Presenting grants no lasting Drive access (AGH-131): `mayViewPresented` grants read-only collaboration access
 *   strictly while the viewer is an admitted participant of a running call presenting that file, and stopping,
 *   replacing, leaving, removing or ending the call immediately revokes access and evicts temporary sessions.
 */

interface ActivePresentation {
  workspace: string;
  call: string;
  file: CallPresentation["file"];
  presenter: CallPresentation["presenter"];
  since: number;
  view?: PresentationViewState;
  /** Users who accessed this file via temporary presentation view grant during this presentation. */
  viewers: Set<string>;
  /** Token-bucket state for rate-limiting `meet.present.view`. */
  tokens: number;
  lastRefillAt: number;
}

export interface PresentationServiceOptions {
  calls: Calls;
  documents?: () => Documents | undefined;
  collab?: () => PresentationCollab | undefined;
  events?: Events;
  audiences?: () => Audiences | undefined;
  delegations?: () => AgentDelegations | undefined;
  /** Optional lazy hook called on first/each use and event so the host module can bind late-starting services. */
  onUse?: () => void;
  throttleMs?(workspace: string): Promise<number>;
  available?(context: ExecutionContext): Promise<Availability>;
  now?: () => number;
}

const callKey = (workspace: string, call: string) => `${workspace}\u0000${call}`;
const fileKey = (workspace: string, file: string) => `${workspace}\u0000${file}`;

function snapshotOf(entry: ActivePresentation): CallPresentation {
  return {
    file: { ...entry.file },
    presenter: { ...entry.presenter },
    since: entry.since,
    ...(entry.view ? { view: { ...entry.view, operations: { ...entry.view.operations } } } : {}),
  };
}

export function createPresentationService(options: PresentationServiceOptions) {
  const { calls, events } = options;
  const now = options.now ?? Date.now;
  /** Active presentation per `(workspace, call)`. */
  const byCall = new Map<string, ActivePresentation>();
  /** Reverse index `(workspace, file) -> Set<callKey>` for O(1) lookup in `mayViewPresented`. */
  const byFile = new Map<string, Set<string>>();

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

  /** Removes an active presentation, evicts temporary viewers immediately, and emits `meet.presentation.stopped`. */
  async function endPresentation(
    context: ExecutionContext,
    workspace: string,
    callId: string,
    reason: "stopped" | "replaced" | "presenter_left" | "call_ended" | "appointment_ended",
  ): Promise<CallPresentation | undefined> {
    const removed = indexRemove(workspace, callId);
    if (!removed) return undefined;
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
    input: { call: string; file: string; takeover?: boolean; view?: PresentationViewOperation },
  ): Promise<{ presentation: CallPresentation }> {
    bindLate();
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

    const collab = options.collab?.();
    if (collab) await collab.ensureUnit(caller, file.id);

    const startedAt = now();
    const entry: ActivePresentation = {
      workspace: context.workspace,
      call: input.call,
      file: { id: file.id, name: file.name, kind: file.kind },
      presenter: {
        participant: participant.id,
        user: participant.user.id,
        name: participant.user.name,
        ...(participant.kind ? { kind: participant.kind } : {}),
      },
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
    input: { call: string; file: string; operation: PresentationViewOperation; memberID?: string },
  ): Promise<{ view: PresentationViewState }> {
    bindLate();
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

  async function get(
    context: ExecutionContext,
    input: { call: string },
  ): Promise<{ presentation?: CallPresentation; throttleMs: number }> {
    bindLate();
    const call = await calls.get(context, input.call);
    if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
    const existing = callOver(call.state) ? undefined : byCall.get(callKey(context.workspace, input.call));
    const throttleMs = (await options.throttleMs?.(context.workspace)) ?? PRESENTATION_DEFAULTS.throttleMs;
    return { ...(existing ? { presentation: snapshotOf(existing) } : {}), throttleMs };
  }

  /* ---- Port for RTC (CallView.presenting) and Office (temporary presentation view grant) ---- */
  const port: CallPresentations = {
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
  };

  /* ---- Lifecycle cleanup: call ended, presenter/viewer left or removed, agent appointment ended ---- */
  function onDelegationEnded(delegation: { workspace: string; place: { type: string; id: string }; agent: { id: string } }) {
    if (delegation.place.type !== "rtc.call") return;
    const entry = byCall.get(callKey(delegation.workspace, delegation.place.id));
    if (!entry || entry.presenter.kind !== "agent" || entry.presenter.user !== delegation.agent.id) return;
    void endPresentation(systemContext(delegation.workspace), delegation.workspace, delegation.place.id, "appointment_ended");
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
    const data = event.data as { call?: string; participant?: string; user?: string } | undefined;
    const callId = typeof data?.call === "string" ? data.call : typeof event.subject === "string" ? event.subject : undefined;
    if (!callId) return;
    const entry = byCall.get(callKey(event.workspace, callId));
    if (!entry) return;
    if (event.type === "rtc.call.ended") {
      void endPresentation(systemContext(event.workspace), event.workspace, callId, "call_ended");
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

  /* ---- Host acts for appointed hosting agents (AGH-130, AGH-131, AGH-132) ---- */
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
    ];
    for (const act of acts) hostActs.register(act);
  }

  const wrap = <I, O>(definition: Capability<I, O>["definition"], run: Capability<I, O>["run"]): Capability => ({
    definition,
    ...(options.available ? { availability: options.available } : {}),
    run,
  }) as unknown as Capability;

  const capabilities: Capability[] = [
    wrap(presentationCapabilities.start, (input, context) => start(context, input as Parameters<typeof start>[1])),
    wrap(presentationCapabilities.stop, (input, context) => stop(context, input as Parameters<typeof stop>[1])),
    wrap(presentationCapabilities.view, (input, context) => view(context, input as Parameters<typeof view>[1])),
    wrap(presentationCapabilities.get, (input, context) => get(context, input as Parameters<typeof get>[1])),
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
    close() {
      stopListening?.();
      stopDelegations?.();
      stopDelegations = undefined;
      boundDelegations = undefined;
      boundHostActs = undefined;
      byCall.clear();
      byFile.clear();
    },
  };
}
