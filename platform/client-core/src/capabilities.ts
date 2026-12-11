import { routes } from "@open-workspace/core/api";

import type { CatalogEntry } from "@open-workspace/core/capability";
import type { PartsRefusal } from "@open-workspace/core/parts";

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
  if (!response.ok) throw new CapabilityRefusal(body.code ?? "internal", body.message ?? response.statusText, body);
  return body as T;
}

/*
 * The catalog, fetched once for everything that asks at the same moment: the panel asks whether Copilot answers and
 * whether a generation is offered as it opens, and both read one answer. A later opening of the panel asks again,
 * since an administrator may have turned a feature on meanwhile.
 */
let pending: Promise<CatalogEntry[]> | undefined;
export function capabilityCatalog(): Promise<CatalogEntry[]> {
  pending ??= fetch(routes.capabilities, { cache: "no-store" }).then((response) => response.ok ? response.json() as Promise<CatalogEntry[]> : [])
    .finally(() => { setTimeout(() => { pending = undefined; }, 0); });
  return pending;
}
