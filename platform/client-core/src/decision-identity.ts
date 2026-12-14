import { createElement, useEffect, useSyncExternalStore, type ComponentType } from "react";
import {
  DECISION_GOAL_CAPABILITIES,
  DECISION_GOAL_EVENTS,
  type ActiveGoalSummary,
  type DecisionIdentitySnapshot,
} from "@open-workspace/core/decision-goals";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import {
  currentSession,
  isCurrentSuiteEnabled,
  sessionScope,
  subscribeSession,
  useSession,
} from "./account.ts";
import { callCapability } from "./capabilities.ts";
import { liveChannel } from "./live.ts";

/*
 * Shared Client-Core Decision Identity Service (ADR 0117).
 *
 * Single source of truth across Drive, Office, Chat, Mail, Calendar, Meet, and Shell for:
 *   - Whether the signed-in user may initiate Decision Goals (`canInitiateGoal`)
 *   - Which active Decision Goals they participate in and their exact role (`owner`/`decider`/`contributor`/`observer`)
 *   - Which active Decision Goal is currently focused (`focusedGoalId`)
 *   - Whether contextual decision collection controls should appear (`mayShowDecisionButtons`)
 *
 * Syncs automatically on session changes and over the shared `live` channel whenever goals
 * or the organization's goal-initiation policy change.
 */

export interface DecisionIdentityState {
  loaded: boolean;
  snapshot?: DecisionIdentitySnapshot;
  focusedGoalId?: string;
}

const FOCUS_STORAGE_PREFIX = "ow.decisionGoal.focus.";
const LIVE_EVENT_TYPES = [
  DECISION_GOAL_EVENTS.goalCreated,
  DECISION_GOAL_EVENTS.goalUpdated,
  DECISION_GOAL_EVENTS.goalArchived,
  DECISION_GOAL_EVENTS.goalReopened,
  DECISION_GOAL_EVENTS.policyUpdated,
];

let state: DecisionIdentityState = { loaded: false };
let activeScope: string | undefined;
let inflight: Promise<DecisionIdentitySnapshot | undefined> | undefined;
let stopLive: (() => void) | undefined;
let initializedSessionWatch = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function readStoredFocus(scope: string): string | undefined {
  try {
    return typeof sessionStorage !== "undefined"
      ? (sessionStorage.getItem(`${FOCUS_STORAGE_PREFIX}${scope}`) || undefined)
      : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredFocus(scope: string | undefined, goalId: string | undefined): void {
  if (!scope) return;
  try {
    if (typeof sessionStorage === "undefined") return;
    if (goalId) sessionStorage.setItem(`${FOCUS_STORAGE_PREFIX}${scope}`, goalId);
    else sessionStorage.removeItem(`${FOCUS_STORAGE_PREFIX}${scope}`);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function resolveFocusedGoalId(
  snapshot: DecisionIdentitySnapshot | undefined,
  preferred: string | undefined,
): string | undefined {
  const active = snapshot?.activeGoals ?? [];
  if (active.length === 0) return undefined;
  if (preferred && active.some((g) => g.id === preferred)) return preferred;
  return active[0]?.id;
}

function ensureSessionWatcher(): void {
  if (initializedSessionWatch) return;
  initializedSessionWatch = true;
  subscribeSession(() => {
    const nextScope = sessionScope(currentSession());
    if (nextScope !== activeScope) {
      resetForScope(nextScope);
      if (nextScope) void refreshDecisionIdentity();
    }
  });
}

function resetForScope(nextScope: string | undefined): void {
  stopLive?.();
  stopLive = undefined;
  inflight = undefined;
  activeScope = nextScope;
  state = {
    loaded: false,
    focusedGoalId: nextScope ? readStoredFocus(nextScope) : undefined,
  };
  notify();
}

function ensureLiveSubscription(scope: string): void {
  if (stopLive || typeof window === "undefined") return;
  void liveChannel()
    .then((channel) => {
      if (activeScope !== scope || stopLive) return;
      stopLive = channel.listen(
        LIVE_EVENT_TYPES,
        () => { void refreshDecisionIdentity(); },
        () => { void refreshDecisionIdentity(); },
      );
    })
    .catch(() => undefined);
}

export async function refreshDecisionIdentity(): Promise<DecisionIdentitySnapshot | undefined> {
  ensureSessionWatcher();
  const who = currentSession();
  const scope = sessionScope(who);
  if (!who?.principal?.workspace || !scope) {
    if (activeScope !== undefined || state.snapshot !== undefined) {
      resetForScope(undefined);
    }
    return undefined;
  }
  if (scope !== activeScope) {
    resetForScope(scope);
  }
  if (!isCurrentSuiteEnabled(FEATURE_SUITES.decisionsCore)) {
    state = { loaded: true, snapshot: undefined, focusedGoalId: undefined };
    notify();
    return undefined;
  }
  if (inflight) return inflight;

  const expectedScope = scope;
  const run = callCapability<DecisionIdentitySnapshot>(DECISION_GOAL_CAPABILITIES.identityMe, {})
    .then((snapshot) => {
      if (activeScope !== expectedScope) return undefined;
      const focusedGoalId = resolveFocusedGoalId(snapshot, state.focusedGoalId ?? readStoredFocus(expectedScope));
      writeStoredFocus(expectedScope, focusedGoalId);
      state = { loaded: true, snapshot, focusedGoalId };
      ensureLiveSubscription(expectedScope);
      notify();
      return snapshot;
    })
    .catch(() => {
      if (activeScope !== expectedScope) return undefined;
      state = { ...state, loaded: true };
      notify();
      return undefined;
    })
    .finally(() => {
      if (inflight === run) inflight = undefined;
    });

  inflight = run;
  return run;
}

export function getDecisionIdentityState(): DecisionIdentityState {
  ensureSessionWatcher();
  const who = currentSession();
  const scope = sessionScope(who);
  if (scope && scope !== activeScope) {
    resetForScope(scope);
    void refreshDecisionIdentity();
  } else if (scope && !state.loaded && !inflight && isCurrentSuiteEnabled(FEATURE_SUITES.decisionsCore)) {
    void refreshDecisionIdentity();
  }
  return state;
}

export function subscribeDecisionIdentity(listener: () => void): () => void {
  ensureSessionWatcher();
  listeners.add(listener);
  const unsubSession = subscribeSession(listener);
  return () => {
    listeners.delete(listener);
    unsubSession();
  };
}

export function setFocusedGoalId(goalId: string | undefined): void {
  const next = resolveFocusedGoalId(state.snapshot, goalId);
  if (next === state.focusedGoalId) return;
  writeStoredFocus(activeScope, next);
  state = { ...state, focusedGoalId: next };
  notify();
}

export function goalsForResource(type: string, id: string): ActiveGoalSummary[] {
  const normType = type === "file" ? FILE_RESOURCE : type;
  const active = state.snapshot?.activeGoals ?? [];
  return active.filter((g) =>
    g.boundResources.some((b) => (b.type === "file" ? FILE_RESOURCE : b.type) === normType && b.id === id),
  );
}

/**
 * Determines whether decision-collection controls ("Use as evidence…", "Mark as a decision")
 * should be displayed for the signed-in caller across workspace apps.
 *
 * - Under `scoped` initiation policy (enterprise strict mode): ONLY users holding an active
 *   `owner`, `decider`, or `contributor` role on at least one active Decision Goal see collection buttons.
 * - Under `everyone` initiation policy (default): active members who may initiate goals or hold
 *   an active collector role see collection controls; guests and excluded users never see them.
 */
export function mayShowDecisionButtons(): boolean {
  if (!isCurrentSuiteEnabled(FEATURE_SUITES.decisionsCore)) return false;
  const who = currentSession();
  // Before a session loads (or in unit tests without a live session), keep suite default.
  if (who === undefined) return true;
  if (!who?.principal?.workspace) return false;
  if (who.principal.workspace.role === "guest") return false;
  const current = getDecisionIdentityState();
  if (!current.snapshot) {
    // Before initial identity snapshot resolves, avoid flashing controls out of existing flows.
    return !current.loaded;
  }
  if (current.snapshot.initiationPolicyMode === "scoped") {
    return current.snapshot.hasActiveCollectorIdentity;
  }
  return current.snapshot.hasActiveCollectorIdentity || current.snapshot.canInitiateGoal;
}

export function useDecisionIdentity(resource?: { type: string; id: string }) {
  const session = useSession();
  const current = useSyncExternalStore(
    subscribeDecisionIdentity,
    getDecisionIdentityState,
    getDecisionIdentityState,
  );
  const scope = sessionScope(session);

  useEffect(() => {
    if (scope && !current.loaded) {
      void refreshDecisionIdentity();
    }
  }, [scope, current.loaded]);

  const activeGoals = current.snapshot?.activeGoals ?? [];
  const resourceGoals = resource
    ? activeGoals.filter((g) =>
        g.boundResources.some(
          (b) =>
            (b.type === "file" ? FILE_RESOURCE : b.type) === (resource.type === "file" ? FILE_RESOURCE : resource.type)
            && b.id === resource.id,
        ),
      )
    : [];
  const focusedGoal =
    resourceGoals[0]
    ?? activeGoals.find((g) => g.id === current.focusedGoalId)
    ?? activeGoals[0];

  return {
    loaded: current.loaded,
    snapshot: current.snapshot,
    canInitiateGoal: current.snapshot?.canInitiateGoal ?? false,
    initiationPolicyMode: current.snapshot?.initiationPolicyMode ?? "everyone",
    activeGoals,
    resourceGoals,
    focusedGoal,
    focusedGoalId: focusedGoal?.id,
    hasActiveGoalIdentity: activeGoals.length > 0,
    hasActiveCollectorIdentity: current.snapshot?.hasActiveCollectorIdentity ?? false,
    hasActiveDeciderIdentity: current.snapshot?.hasActiveDeciderIdentity ?? false,
    mayShowDecisionButtons: mayShowDecisionButtons(),
    setFocusedGoalId,
    refresh: refreshDecisionIdentity,
  };
}

// ---------------------------------------------------------------------------
// Lazy Editor Goal Bar & Attached Decision Chain Slot (keeps entry script light)
// ---------------------------------------------------------------------------

export interface EditorGoalSlotProps {
  fileId: string;
  fileName: string;
  fileKind: string;
  canEdit: boolean;
}

export type EditorGoalSlotRenderer = ComponentType<EditorGoalSlotProps>;

let editorGoalRenderer: EditorGoalSlotRenderer | undefined;
const slotListeners = new Set<() => void>();

export function registerEditorGoalSlot(renderer: EditorGoalSlotRenderer | undefined): () => void {
  if (editorGoalRenderer !== renderer) {
    editorGoalRenderer = renderer;
    for (const l of slotListeners) l();
  }
  return () => {
    if (editorGoalRenderer === renderer && renderer !== undefined) {
      editorGoalRenderer = undefined;
      for (const l of slotListeners) l();
    }
  };
}

function subscribeEditorSlot(listener: () => void): () => void {
  slotListeners.add(listener);
  return () => { slotListeners.delete(listener); };
}

function getEditorSlot(): EditorGoalSlotRenderer | undefined {
  return editorGoalRenderer;
}

export function EditorGoalSlot(props: EditorGoalSlotProps) {
  const Renderer = useSyncExternalStore(subscribeEditorSlot, getEditorSlot, getEditorSlot);
  if (!Renderer) return null;
  return createElement(Renderer, props);
}
