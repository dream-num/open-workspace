import { createElement, useSyncExternalStore, type ComponentType } from "react";
import type { PinnedAnchor } from "@open-workspace/core/anchors";

/*
 * Pure TypeScript store and `createElement`-based slot component backing `decision-stance-slot.tsx` (E.15, BP90).
 * Kept in a `.ts` module (matching `text.ts`) so Node `--experimental-strip-types --test` can execute unit tests
 * directly alongside React 19 `renderToStaticMarkup` while `decision-stance-slot.tsx` re-exports the public surface.
 */

export type DecisionStanceSourceKind = "chat" | "comment" | "minutes";

export interface DecisionStanceProposalTarget {
  decisionId: string;
  optionId: string;
  optionVersion: number;
  proposalEvidenceId?: string;
  anchor: PinnedAnchor;
  sourceKind: DecisionStanceSourceKind;
}

export type DecisionStanceRenderer = ComponentType<{ target: DecisionStanceProposalTarget }>;

let registeredRenderer: DecisionStanceRenderer | undefined;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeDecisionStanceRenderer(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Registers the renderer that draws inline stance controls for a decision option proposal.
 * Avoids spurious notifications when the active renderer is unchanged; returns a stale-safe disposer.
 */
export function registerDecisionStanceRenderer(renderer: DecisionStanceRenderer | undefined): () => void {
  if (registeredRenderer !== renderer) {
    registeredRenderer = renderer;
    notify();
  }
  return () => {
    if (registeredRenderer === renderer && renderer !== undefined) {
      registeredRenderer = undefined;
      notify();
    }
  };
}

export function getDecisionStanceRenderer(): DecisionStanceRenderer | undefined {
  return registeredRenderer;
}

/** Renders the registered decision stance controls for `target`, or `null` when no renderer is registered. */
export function DecisionStanceSlot({ target }: { target: DecisionStanceProposalTarget }) {
  const Renderer = useSyncExternalStore(
    subscribeDecisionStanceRenderer,
    getDecisionStanceRenderer,
    getDecisionStanceRenderer,
  );
  if (!Renderer) return null;
  return createElement(Renderer, { target });
}
