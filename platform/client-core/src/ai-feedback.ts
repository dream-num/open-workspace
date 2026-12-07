import { useEffect, useState } from "react";
import { routes } from "@open-workspace/core/api";
import type { FeedbackOutputKind, ImplicitFeedbackSignal } from "@open-workspace/core/ai-feedback";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { useSession } from "./account";
import { callCapability } from "./capabilities";
import { symbol } from "./ui/symbol";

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

/** Material Symbols (outlined, weight 400) icons for quiet feedback controls. */
export const ThumbUp = /*#__PURE__*/ symbol(
  "M716-120H272v-512l278-288 39 31q6 5 9 14t3 22v10l-45 211h299q24 0 42 18t18 42v81.84q0 7.16 1.5 14.66T915-461L789-171q-8.88 21.25-29.59 36.12Q738.69-120 716-120Zm-384-60h397l126-299v-93H482l53-249-203 214v427Zm0-427v427-427Zm-60-25v60H139v392h133v60H79v-512h193Z",
);
export const ThumbDown = /*#__PURE__*/ symbol(
  "M242-840h444v512L408-40l-39-31q-6-5-9-14t-3-22v-10l45-211H103q-24 0-42-18t-18-42v-81.84q0-7.16-1.5-14.66T43-499l126-290q8.88-21.25 29.59-36.13Q219.31-840 242-840Zm384 60H229L103-481v93h373l-53 249 203-214v-427Zm0 427v-427 427Zm60 25v-60h133v-392H686v-60h193v512H686Z",
);
export const Flag = /*#__PURE__*/ symbol(
  "M200-120v-680h343l19 86h238v370H544l-18.93-85H260v309h-60Zm300-452Zm95 168h145v-250H511l-19-86H260v251h316l19 85Z",
);

let pendingCatalog: Promise<CatalogEntry[]> | undefined;

function fetchCapabilityCatalog(): Promise<CatalogEntry[]> {
  pendingCatalog ??= fetch(routes.capabilities, { cache: "no-store" })
    .then((response) => (response.ok ? (response.json() as Promise<CatalogEntry[]>) : []))
    .catch(() => [])
    .finally(() => {
      setTimeout(() => {
        pendingCatalog = undefined;
      }, 0);
    });
  return pendingCatalog;
}

/** Checks whether a feedback capability is currently `ready` in the active workspace catalog. */
export async function checkFeedbackCapabilityReady(id: string): Promise<boolean> {
  const entries = await fetchCapabilityCatalog();
  const found = entries.find((entry) => entry.id === id);
  return found?.availability.state === "ready";
}

/**
 * React hook returning true ONLY when the requested feedback capability is `ready` for the
 * signed-in non-guest member in the active workspace (X.7 / Decision 0054).
 */
export function useFeedbackCapabilityReady(id: string): boolean {
  const session = useSession();
  const workspaceId = session?.principal?.workspace?.id ?? "";
  const role = session?.principal?.workspace?.role;
  const userId = session?.principal?.user?.id ?? "";
  const eligibleRole = role !== "guest";
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!eligibleRole) {
      setReady(false);
      return;
    }
    let live = true;
    void checkFeedbackCapabilityReady(id).then(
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
  }, [id, workspaceId, userId, eligibleRole]);

  return eligibleRole && ready;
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
 * when no AI model is configured (X.7).
 */
export async function recordImplicitFeedbackSignal(
  outputId: string,
  signal: ImplicitFeedbackSignal,
  outputKind?: FeedbackOutputKind,
): Promise<void> {
  const trimmed = outputId.trim();
  if (!trimmed) return;
  try {
    const ready = await checkFeedbackCapabilityReady(capability("copilot.feedback.signal"));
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
