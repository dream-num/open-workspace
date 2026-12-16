import { routes } from "@open-workspace/core/api";

import type { CatalogEntry } from "@open-workspace/core/capability";
import type { PartsRefusal } from "@open-workspace/core/parts";
import { session, subscribeSession } from "./account.ts";
import { createAvailabilityCache } from "./availability-cache.ts";

/** Keep only the label variant, never a tool's full input, in the conversation history. */
export function capabilityLabelKey(capability: string, input?: unknown) {
  const key = `workspace.capability.${capability}`;
  if (capability === "drive.folder.create" && input && typeof input === "object" && "name" in input) {
    return "project" in input && input.project === true ? `${key}.sharedDrive` : `${key}.folder`;
  }
  return key;
}

/** Recognize only a complete registered action name. Leave filenames, URLs and free text alone. */
export function capabilityText(t: (key: string) => string, text: string) {
  if (!/^[\w-]+(?:\.[\w-]+)+$/.test(text)) return text;
  const key = text.startsWith(capabilityLabelKey("")) ? text : capabilityLabelKey(text);
  const label = t(key);
  return label === key ? text : label;
}

/** Older runs and extensions may have a public description before they have a translated label. */
export function capabilityLabel(t: (key: string) => string, id: string, options: { description?: string; input?: unknown; key?: string } = {}) {
  const { description, input, key = capabilityLabelKey(id, input) } = options;
  const label = t(key);
  if (label !== key) return label;
  const base = id.split(":")[0];
  if (key !== capabilityLabelKey(base)) {
    const fallback = capabilityText(t, base);
    if (fallback !== base) return fallback;
  }
  if (description && description !== id && description !== base && description !== key) return description;
  return base.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._-]+/g, " ");
}

/*
 * Calling a capability from the page: the same definition and implementation programs reach over HTTP and MCP
 * (platform/server-core/src/capabilities.ts), answered with its output or refused with a code and a reason.
 */

/** A capability's refusal: `code` is the standard error (`forbidden`, `conflict`, ...), `message` its reason in words. */
export class CapabilityRefusal extends Error {
  readonly code: string;
  /** What the refusal says beside its words, and the capabilities that help the person on, as the server gives them. */
  readonly detail?: unknown;
  readonly hintCapabilities?: readonly string[];
  constructor(code: string, message: string, { detail, hintCapabilities }: { detail?: unknown; hintCapabilities?: readonly string[] } = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.hintCapabilities = hintCapabilities;
  }
}

/** The protected parts something was refused for (decision 0095), and the capability that asks for access to one of them. */
export function partsRefused(error: unknown): (PartsRefusal & { ask: string }) | undefined {
  if (!(error instanceof CapabilityRefusal)) return undefined;
  const parts = (error.detail as Partial<PartsRefusal> | undefined)?.parts;
  const ask = error.hintCapabilities?.[0];
  return Array.isArray(parts) && parts.length && ask ? { parts, ask } : undefined;
}

export async function callCapability<T>(id: string, input: object = {}, options: { idempotencyKey?: string; signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(routes.capability(id), {
    method: "POST", headers: { "Content-Type": "application/json", ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}) },
    body: JSON.stringify(input), cache: "no-store", signal: options.signal,
  });
  // Without the workspace server, what answers is not the server, and its answer is not one.
  const body = await response.json().catch(() => ({ code: "internal" }));
  if (!response.ok) {
    // A module omitted from this installation has no route. The router's JSON 404 carries no workspace error code.
    const code = body.code ?? (response.status === 404 ? "not_found" : "internal");
    throw new CapabilityRefusal(code, body.message ?? response.statusText, body);
  }
  return body as T;
}

const availability = createAvailabilityCache(async ids => {
  const query = new URLSearchParams({ availability: ids.join(",") });
  const response = await fetch(`${routes.capabilities}?${query}`, { cache: "no-store" });
  if (!response.ok) throw new Error(response.statusText);
  return response.json();
});

// The cache belongs to one confirmed session. A new workspace, role or sign-in discards even in-flight results.
subscribeSession(availability.clear);

export async function capabilityAvailability(id: string, options: { refresh?: boolean } = {}) {
  if (!(await session())?.principal) return undefined;
  return availability.read(id, options.refresh);
}

/** Full definitions for catalog browsing only. Use capabilityAvailability for individual controls. */
let pending: Promise<CatalogEntry[]> | undefined;
export function capabilityCatalog(): Promise<CatalogEntry[]> {
  pending ??= fetch(routes.capabilities, { cache: "no-store" }).then((response) => response.ok ? response.json() as Promise<CatalogEntry[]> : [])
    .finally(() => { setTimeout(() => { pending = undefined; }, 0); });
  return pending;
}
