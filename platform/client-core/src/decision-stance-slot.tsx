import { useSyncExternalStore, type ComponentType } from "react";
import type { PinnedAnchor } from "@open-workspace/core/anchors";

/*
 * Client-core contribution slot for inline decision stances (E.15, BP90).
 *
 * Allows Chat messages, Office comment threads, and Meeting minutes to render quick stance controls
 * (`Agree`, `Disagree`, `Agree with conditions`, `Question`) on option proposals without importing
 * `modules/decisions/client` and with zero entry-bundle cost when Decisions is absent or unloaded.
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

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Registers the renderer that draws inline stance controls for a decision option proposal.
 * Returns a disposer function that unregisters this renderer if it is still active.
 */
export function registerDecisionStanceRenderer(renderer: DecisionStanceRenderer | undefined): () => void {
  registeredRenderer = renderer;
  notify();
  return () => {
    if (registeredRenderer === renderer) {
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
  const Renderer = useSyncExternalStore(subscribe, getDecisionStanceRenderer, getDecisionStanceRenderer);
  if (!Renderer) return null;
  return <Renderer target={target} />;
}
