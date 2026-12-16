import { createElement, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import type { ResolvedCard } from "@open-workspace/core/resource-links";

/*
 * Pure TypeScript store and `createElement`-based contribution slots for resource cards (LK0; CHAT-129, CHAT-134).
 *
 * - Modules may register a custom body renderer for their own resource types (e.g. an event or a meeting) via
 *   `registerResourceCardBody`; files use the default card body built in LK3.
 * - `registerResourceCardRenderer` lets the full `ResourceCard` implementation plug into the slot cleanly.
 * Kept in `.ts` (matching `decision-stance-store.ts`) so Node `--experimental-strip-types --test` executes tests directly.
 */

export interface ResourceCardBodyProps {
  card: ResolvedCard;
  href?: string;
  onOpen?: () => void;
}

export type ResourceCardBodyRenderer = ComponentType<ResourceCardBodyProps>;

export interface ResourceCardSlotProps {
  openInNewTab?: boolean;
  card: ResolvedCard;
  href?: string;
  onOpen?: () => void;
  onCopyLink?: () => void;
  onSummarize?: () => void;
  onRequestAccess?: () => void;
  onRetry?: () => void;
  accessControl?: ReactNode;
  loading?: boolean;
  error?: boolean;
}

export type ResourceCardRenderer = ComponentType<ResourceCardSlotProps>;

let bodyRenderers = new Map<string, ResourceCardBodyRenderer>();
let cardRenderer: ResourceCardRenderer | undefined;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeResourceCardSlots(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Registers a custom body renderer for a `<module>.<type>` (or card `kind`, e.g. "event", "meeting"). */
export function registerResourceCardBody(typeOrKind: string, renderer: ResourceCardBodyRenderer): () => void {
  if (bodyRenderers.get(typeOrKind) !== renderer) {
    bodyRenderers = new Map(bodyRenderers);
    bodyRenderers.set(typeOrKind, renderer);
    notify();
  }
  return () => {
    if (bodyRenderers.get(typeOrKind) === renderer) {
      bodyRenderers = new Map(bodyRenderers);
      bodyRenderers.delete(typeOrKind);
      notify();
    }
  };
}

export function getResourceCardBody(typeOrKind: string): ResourceCardBodyRenderer | undefined {
  return bodyRenderers.get(typeOrKind);
}

/** Registers the top-level `ResourceCard` renderer (provided by LK3). */
export function registerResourceCardRenderer(renderer: ResourceCardRenderer | undefined): () => void {
  if (cardRenderer !== renderer) {
    cardRenderer = renderer;
    notify();
  }
  return () => {
    if (cardRenderer === renderer && renderer !== undefined) {
      cardRenderer = undefined;
      notify();
    }
  };
}

export function getResourceCardRenderer(): ResourceCardRenderer | undefined {
  return cardRenderer;
}

/** Renders the registered custom body for `card.ref.type` or `card.kind`, else `fallback`. */
export function ResourceCardBodySlot({
  card,
  href,
  onOpen,
  fallback = null,
}: ResourceCardBodyProps & { fallback?: ReactNode }) {
  const map = useSyncExternalStore(subscribeResourceCardSlots, () => bodyRenderers, () => bodyRenderers);
  const Renderer = map.get(card.ref.type) ?? (card.state === "ok" ? map.get(card.kind) : undefined);
  if (!Renderer) return fallback;
  return createElement(Renderer, { card, href, onOpen });
}

/** Renders the registered `ResourceCard` component, or `null` before one is installed. */
export function ResourceCardSlot(props: ResourceCardSlotProps) {
  const Renderer = useSyncExternalStore(
    subscribeResourceCardSlots,
    getResourceCardRenderer,
    getResourceCardRenderer,
  );
  if (!Renderer) return null;
  return createElement(Renderer, props);
}
