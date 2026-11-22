import type { operations, paths } from "./schema.js";

type CapabilityPath = Extract<keyof paths, `/workspace-api/capabilities/${string}`>;
type CapabilityAt<Path> = Path extends `/workspace-api/capabilities/${infer Id}` ? Id : never;
export type CapabilityId = Extract<CapabilityAt<CapabilityPath>, keyof operations>;
export type CapabilityInput<Id extends CapabilityId> =
  operations[Id] extends { requestBody: { content: { "application/json": infer Input } } } ? Input : never;
export type CapabilityResult<Id extends CapabilityId> = operations[Id] extends { responses: { 200: { content: infer Content } } }
  ? Content extends { "application/json": infer Output } ? Output : Content extends { "image/png": unknown } ? Blob : never
  : never;

export interface ClientOptions {
  /** An origin or the base URL under which this workspace is hosted. */
  baseUrl: string | URL;
  headers?: HeadersInit;
  fetch?: typeof globalThis.fetch;
}

type OperationHeaders<Id extends CapabilityId> = operations[Id] extends { parameters: { header?: infer Header } }
  ? NonNullable<Header> : never;

export type CallOptions<Id extends CapabilityId> = {
  signal?: AbortSignal;
  /** Reuse a key and the same input to repeat a command safely. Queries have no such header. */
  idempotencyKey?: [OperationHeaders<Id>] extends [never] ? never : OperationHeaders<Id> extends { "Idempotency-Key"?: string } ? string : never;
};

export class WorkspaceApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfter: string | null;

  constructor(response: Response, detail: unknown) {
    const body = typeof detail === "object" && detail !== null ? detail : undefined;
    super(body && "message" in body && typeof body.message === "string" ? body.message : `Workspace returned HTTP ${response.status}.`);
    this.name = "WorkspaceApiError";
    this.status = response.status;
    this.retryAfter = response.headers.get("Retry-After");
    if (body && "code" in body && typeof body.code === "string") this.code = body.code;
  }
}

export function createWorkspaceClient(options: ClientOptions) {
  const base = new URL(options.baseUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const endpoint = new URL("workspace-api/capabilities/", base);
  const send = options.fetch ?? globalThis.fetch;
  const defaults = new Headers(options.headers);

  return {
    async call<Id extends CapabilityId>(id: Id, input: CapabilityInput<Id>, call: CallOptions<Id> = {}): Promise<CapabilityResult<Id>> {
      const headers = new Headers(defaults);
      headers.set("Content-Type", "application/json");
      if (call.idempotencyKey !== undefined) headers.set("Idempotency-Key", call.idempotencyKey);
      const response = await send(new URL(encodeURIComponent(id), endpoint), { method: "POST", headers, body: JSON.stringify(input), signal: call.signal });
      if (!response.ok) throw new WorkspaceApiError(response, await response.json().catch(() => undefined));
      const media = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      return (media === "image/png" ? await response.blob() : await response.json()) as CapabilityResult<Id>;
    },
  };
}

export type { operations, paths };
