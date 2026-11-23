import { routes } from "@open-workspace/core/api";

/*
 * Calling a capability from the page: the same definition and implementation programs reach over HTTP and MCP
 * (platform/server-core/src/capabilities.ts), answered with its output or refused with a code and a reason.
 */

/** A capability's refusal: `code` is the standard error (`forbidden`, `conflict`, ...), `message` its reason in words. */
export class CapabilityRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function callCapability<T>(id: string, input: object = {}, options: { idempotencyKey?: string } = {}): Promise<T> {
  const response = await fetch(routes.capability(id), {
    method: "POST", headers: { "Content-Type": "application/json", ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}) },
    body: JSON.stringify(input), cache: "no-store",
  });
  // Without the workspace server, what answers is not the server, and its answer is not one.
  const body = await response.json().catch(() => ({ code: "internal" }));
  if (!response.ok) throw new CapabilityRefusal(body.code ?? "internal", body.message ?? response.statusText);
  return body as T;
}
