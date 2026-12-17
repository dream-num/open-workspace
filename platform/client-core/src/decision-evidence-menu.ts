import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { EvidenceKind } from "@open-workspace/core/project-records";
import type { PassageAnchorQuote } from "@open-workspace/core/knowledge";
import { mayShowDecisionButtons, subscribeProjectIdentity } from "./project-identity.ts";

/*
 * Optional client-core contribution hook for "Use as evidence" (E.15, BP91).
 *
 * Chat, Office, Mail, Minutes, Calendar, and Tasks menus check `hasDecisionEvidencePicker()` and call
 * `openDecisionEvidencePicker(target)` without importing `modules/projects/client` or adding picker UI
 * to the first-load entry script.
 */

export interface DecisionEvidenceMenuTarget {
  anchor: PinnedAnchor;
  quote?: PassageAnchorQuote;
  title?: string;
  excerpt?: string;
  suggestedKind?: EvidenceKind;
  suggestedDecisionId?: string;
  sourceApp?: string;
}

export type DecisionEvidencePickerHandler = (target: DecisionEvidenceMenuTarget) => void | Promise<void>;

export function createEvidencePicker(canCollect: () => boolean) {
  let pickerHandler: DecisionEvidencePickerHandler | undefined;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) listener();
  }

  /**
   * Registers the workspace's "Use as evidence" picker handler (called by `modules/projects/client`).
   * Avoids spurious notifications when the handler is unchanged; returns a stale-safe disposer.
   */
  function registerDecisionEvidencePicker(handler: DecisionEvidencePickerHandler | undefined): () => void {
    if (pickerHandler !== handler) {
      pickerHandler = handler;
      notify();
    }
    return () => {
      if (pickerHandler === handler && handler !== undefined) {
        pickerHandler = undefined;
        notify();
      }
    };
  }

  function hasDecisionEvidencePicker(): boolean {
    return pickerHandler !== undefined && canCollect();
  }

  function subscribeDecisionEvidencePicker(listener: () => void): () => void {
    listeners.add(listener);
    const unsubIdentity = subscribeProjectIdentity(listener);
    return () => {
      listeners.delete(listener);
      unsubIdentity();
    };
  }

  /** Opens the registered evidence picker for `target`. Safely guards async rejections and returns `false` when unregistered or disabled. */
  function openDecisionEvidencePicker(target: DecisionEvidenceMenuTarget): boolean {
    if (!hasDecisionEvidencePicker() || !pickerHandler) return false;
    try {
      void Promise.resolve(pickerHandler(target)).catch(() => undefined);
    } catch {
      return false;
    }
    return true;
  }

  return { registerDecisionEvidencePicker, hasDecisionEvidencePicker, subscribeDecisionEvidencePicker, openDecisionEvidencePicker };
}

export const {
  registerDecisionEvidencePicker, hasDecisionEvidencePicker, subscribeDecisionEvidencePicker, openDecisionEvidencePicker,
} = createEvidencePicker(mayShowDecisionButtons);
