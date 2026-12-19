import { createElement, useEffect, useSyncExternalStore, type ComponentType } from "react";
import {
  PROJECT_CAPABILITIES,
  PROJECT_EVENTS,
  type ActiveGoalSummary,
  type ProjectIdentitySnapshot,
} from "@open-workspace/core/projects";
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
 * Shared Client-Core Project access Service (ADR 0122).
 *
 * Single source of truth across Drive, Office, Chat, Mail, Calendar, Meet, and Shell for:
 *   - Whether the signed-in user may initiate Projects (`canInitiateGoal`)
 *   - Which active Projects they participate in and their exact role (`owner`/`decider`/`contributor`/`observer`)
 *   - Which active Project is currently focused (`focusedProjectId`)
 *   - Whether contextual decision collection controls should appear (`mayShowDecisionButtons`)
 *
 * Syncs automatically on session changes and over the shared `live` channel whenever goals
 * or the organization's project creation policy change.
 */

export interface ProjectIdentityState {
  loaded: boolean;
  snapshot?: ProjectIdentitySnapshot;
  focusedProjectId?: string;
}

const FOCUS_STORAGE_PREFIX = "ow.project.focus.";
const LIVE_EVENT_TYPES = [
  PROJECT_EVENTS.goalCreated,
  PROJECT_EVENTS.goalUpdated,
  PROJECT_EVENTS.goalArchived,
  PROJECT_EVENTS.goalReopened,
  PROJECT_EVENTS.policyUpdated,
];

let state: ProjectIdentityState = { loaded: false };
let activeScope: string | undefined;
let inflight: Promise<ProjectIdentitySnapshot | undefined> | undefined;
let stopLive: (() => void) | undefined;
let initializedSessionWatch = false;
const listeners = new Set<() => void>();
const targets = new Map<string, { type: string; id: string; readers: number }>();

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

function writeStoredFocus(scope: string | undefined, projectId: string | undefined): void {
  if (!scope) return;
  try {
    if (typeof sessionStorage === "undefined") return;
    if (projectId) sessionStorage.setItem(`${FOCUS_STORAGE_PREFIX}${scope}`, projectId);
    else sessionStorage.removeItem(`${FOCUS_STORAGE_PREFIX}${scope}`);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function resolveFocusedProjectId(
  snapshot: ProjectIdentitySnapshot | undefined,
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
      if (nextScope) void refreshProjectIdentity();
    }
  });
}

function resetForScope(nextScope: string | undefined): void {
  stopLive?.();
  stopLive = undefined;
  inflight = undefined;
  targets.clear();
  activeScope = nextScope;
  state = {
    loaded: false,
    focusedProjectId: nextScope ? readStoredFocus(nextScope) : undefined,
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
        () => { void refreshProjectIdentity(); },
        () => { void refreshProjectIdentity(); },
      );
    })
    .catch(() => undefined);
}

export async function refreshProjectIdentity(): Promise<ProjectIdentitySnapshot | undefined> {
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
  if (!isCurrentSuiteEnabled(FEATURE_SUITES.projectsCore)) {
    state = { loaded: true, snapshot: undefined, focusedProjectId: undefined };
    notify();
    return undefined;
  }
  if (inflight) return inflight;

  const expectedScope = scope;
  const bindingTargets = Array.from(targets.values(), ({ type, id }) => ({ type, id }));
  const run = callCapability<ProjectIdentitySnapshot>(PROJECT_CAPABILITIES.identityMe, bindingTargets.length <= 100 ? { bindingTargets } : {})
    .then((snapshot) => {
      if (activeScope !== expectedScope) return undefined;
      const focusedProjectId = resolveFocusedProjectId(snapshot, state.focusedProjectId ?? readStoredFocus(expectedScope));
      writeStoredFocus(expectedScope, focusedProjectId);
      state = { loaded: true, snapshot, focusedProjectId };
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

export function getProjectIdentityState(): ProjectIdentityState {
  ensureSessionWatcher();
  const who = currentSession();
  const scope = sessionScope(who);
  if (scope && scope !== activeScope) {
    resetForScope(scope);
    void refreshProjectIdentity();
  } else if (scope && !state.loaded && !inflight && isCurrentSuiteEnabled(FEATURE_SUITES.projectsCore)) {
    void refreshProjectIdentity();
  }
  return state;
}

export function subscribeProjectIdentity(listener: () => void): () => void {
  ensureSessionWatcher();
  listeners.add(listener);
  const unsubSession = subscribeSession(listener);
  return () => {
    listeners.delete(listener);
    unsubSession();
  };
}

export function setFocusedProjectId(projectId: string | undefined): void {
  const next = resolveFocusedProjectId(state.snapshot, projectId);
  if (next === state.focusedProjectId) return;
  writeStoredFocus(activeScope, next);
  state = { ...state, focusedProjectId: next };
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
 * Determines whether "Add to project" controls for selected communication
 * should be displayed for the signed-in caller across workspace apps.
 *
 * - Under `scoped` initiation policy (enterprise strict mode): ONLY users holding an active
 *   `owner`, `decider`, or `contributor` role on at least one active Project see collection buttons.
 * Project creation permission alone never implies an active project.
 */
export function mayShowDecisionButtons(): boolean {
  if (!isCurrentSuiteEnabled(FEATURE_SUITES.projectsCore)) return false;
  const who = currentSession();
  if (!who) return false;
  if (!who?.principal?.workspace) return false;
  if (who.principal.workspace.role === "guest") return false;
  const current = getProjectIdentityState();
  return current.snapshot?.hasActiveCollectorIdentity ?? false;
}

export function useProjectIdentity(resource?: { type: string; id: string }) {
  const session = useSession();
  const current = useSyncExternalStore(
    subscribeProjectIdentity,
    getProjectIdentityState,
    getProjectIdentityState,
  );
  const scope = sessionScope(session);

  useEffect(() => {
    if (scope && !current.loaded) {
      void refreshProjectIdentity();
    }
  }, [scope, current.loaded]);

  const type = resource?.type, id = resource?.id;
  useEffect(() => {
    if (!scope || !type || !id) return;
    const key = JSON.stringify([scope, type, id]);
    const target = targets.get(key) ?? { type, id, readers: 0 };
    targets.set(key, target);
    if (++target.readers === 1) {
      // A shell read already in flight has no editor bindings. Wait for it
      // before requesting the current set of open resources together.
      void Promise.resolve(inflight).then(() => {
        if (scope === activeScope && targets.has(key)) void refreshProjectIdentity();
      });
    }
    return () => { if (!--target.readers) targets.delete(key); };
  }, [scope, type, id]);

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
    ?? activeGoals.find((g) => g.id === current.focusedProjectId)
    ?? activeGoals[0];

  return {
    loaded: current.loaded,
    snapshot: current.snapshot,
    canInitiateGoal: current.snapshot?.canInitiateGoal ?? false,
    initiationPolicyMode: current.snapshot?.initiationPolicyMode ?? "everyone",
    activeGoals,
    resourceGoals,
    focusedGoal,
    focusedProjectId: focusedGoal?.id,
    hasActiveProjectIdentity: activeGoals.length > 0,
    hasActiveCollectorIdentity: current.snapshot?.hasActiveCollectorIdentity ?? false,
    hasActiveDeciderIdentity: current.snapshot?.hasActiveDeciderIdentity ?? false,
    mayShowDecisionButtons: mayShowDecisionButtons(),
    setFocusedProjectId,
    refresh: refreshProjectIdentity,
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
