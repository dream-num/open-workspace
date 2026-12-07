import { useEffect, useState } from "react";
import { routes, type Session } from "@open-workspace/core/api";
import type { FeedbackOutputKind, ImplicitFeedbackSignal } from "@open-workspace/core/ai-feedback";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { session as readSession, useSession } from "./account";
import { callCapability } from "./capabilities";
export { Flag, ThumbDown, ThumbUp } from "./ui/icons";

/*
 * Shared client helpers for Supplementary Requirement X (BP69; decision 0082) AI output feedback:
 * - Strict Decision 0054 / X.7 capability-availability gating via GET /workspace-api/capabilities
 *   so zero feedback UI renders and zero 503 requests are sent when no AI model is configured.
 * - Quiet background X.2 implicit feedback signal recording (copied, inserted, regenerated,
 *   re_asked, abandoned) that never interrupts user workflows.
 * - Cross-component notification event so submitting explicit feedback on an output immediately
 *   hides any inline Level 3 feedback request bar for that same output.
 */

/** Marks a capability ID so scripts/messages.mjs does not treat it as an i18n message key. */
export const capability = (id: string) => id;

export const AI_FEEDBACK_SUBMITTED_EVENT = "ow:ai-feedback-submitted";

type SessionWithModels = Session & { modelsConfigured?: boolean };

function isEligibleSession(who: Session | null | undefined): boolean {
  if (!who?.principal) return false;
  if (who.principal.workspace?.role === "guest") return false;
  if ((who as SessionWithModels).modelsConfigured === false) return false;
  return true;
}

let pendingCatalog: { sessionRef: Session | null | undefined; promise: Promise<CatalogEntry[]> } | undefined;

function fetchCapabilityCatalog(sessionRef: Session | null | undefined): Promise<CatalogEntry[]> {
  if (pendingCatalog && pendingCatalog.sessionRef === sessionRef) {
    return pendingCatalog.promise;
  }
  const promise = fetch(routes.capabilities, { cache: "no-store" })
    .then((response) => (response.ok ? (response.json() as Promise<CatalogEntry[]>) : []))
    .catch(() => [])
    .finally(() => {
      if (pendingCatalog?.promise === promise) pendingCatalog = undefined;
    });
  pendingCatalog = { sessionRef, promise };
  return promise;
}

/** Checks whether a feedback capability is currently `ready` in the active workspace catalog. */
export async function checkFeedbackCapabilityReady(
  id: string,
  sessionRef?: Session | null,
): Promise<boolean> {
  const who = sessionRef !== undefined ? sessionRef : await readSession();
  if (!isEligibleSession(who)) return false;
  const entries = await fetchCapabilityCatalog(who);
  const found = entries.find((entry) => entry.id === id);
  return found?.availability.state === "ready";
}

/**
 * React hook returning true ONLY when the requested feedback capability is `ready` for the
 * signed-in non-guest member in the active workspace (X.7 / Decision 0054).
 * Re-evaluates automatically whenever `useSession()` yields a fresh session reference.
 */
export function useFeedbackCapabilityReady(id: string): boolean {
  const currentSession = useSession();
  const eligible = isEligibleSession(currentSession);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!eligible) {
      setReady(false);
      return;
    }
    let live = true;
    void checkFeedbackCapabilityReady(id, currentSession).then(
      (ok) => {
        if (live) setReady(ok);
      },
      () => {
        if (live) setReady(false);
      },
    );
    return () => {
      live = false;
    };
  }, [id, eligible, currentSession]);

  return eligible && ready;
}

/** Notifies mounted Level 3 request bars that explicit feedback was recorded for `outputId`. */
export function notifyFeedbackSubmitted(outputId: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<{ outputId: string }>(AI_FEEDBACK_SUBMITTED_EVENT, { detail: { outputId } }));
  }
}

/**
 * Quietly records an extended X.2 implicit feedback signal (`copied`, `inserted`, `regenerated`,
 * `re_asked`, `abandoned`) in the background, swallowing non-fatal errors and skipping cleanly
 * for unauthenticated views, guests, or workspaces with no AI model configured (X.7).
 */
export async function recordImplicitFeedbackSignal(
  outputId: string,
  signal: ImplicitFeedbackSignal,
  outputKind?: FeedbackOutputKind,
): Promise<void> {
  const trimmed = outputId.trim();
  if (!trimmed) return;
  try {
    const currentSession = await readSession();
    if (!isEligibleSession(currentSession)) return;
    const ready = await checkFeedbackCapabilityReady(capability("copilot.feedback.signal"), currentSession);
    if (!ready) return;
    await callCapability("copilot.feedback.signal", {
      outputId: trimmed,
      signal,
      ...(outputKind ? { outputKind } : {}),
      channel: "page",
    });
  } catch {
    // Non-fatal: implicit signals never interrupt the person's work.
  }
}
