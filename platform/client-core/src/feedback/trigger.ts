import { sanitizeFeedbackPagePath } from "@open-workspace/core/product-feedback";

/*
 * Lightweight trigger channel for the lazy-loaded Send Feedback dialog (BP82; RD.3).
 * Keeps zero heavy canvas or modal code inside the entry bundle.
 */

export interface FeedbackOpenRequest {
  open: boolean;
  pagePath: string;
}

type Listener = (request: FeedbackOpenRequest) => void;

let state: FeedbackOpenRequest = { open: false, pagePath: "#/" };
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) {
    listener(state);
  }
}

export function openFeedbackDialog(pagePath?: string) {
  const raw = pagePath ?? (typeof window !== "undefined" ? (window.location.hash || window.location.pathname || "#/") : "#/");
  state = {
    open: true,
    pagePath: sanitizeFeedbackPagePath(raw),
  };
  emit();
}

export function closeFeedbackDialog() {
  if (!state.open) return;
  state = { ...state, open: false };
  emit();
}

export function getFeedbackDialogState(): FeedbackOpenRequest {
  return state;
}

export function subscribeFeedbackDialog(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
