/*
 * The TypeScript client of the Open Workspace HTTP API (X3, AGF-007). It depends on nothing, so that it can be
 * published alone and run in Node and in browsers. Its types come from the server's OpenAPI description
 * (generate.ts): a call names a capability by its id and takes its input, and answers with its output.
 *
 * A command gets an idempotency key of its own unless the caller gives one, and every attempt of that call carries the
 * same key: a call that got no answer, or a refusal the server marks retryable, is sent again without doing anything
 * twice (decision 0021, AGT-09, AGT-16). When the attempts run out without an answer, the refusal says the result is
 * unknown and names the key to send again with (AGF-019).
 */

/** The kinds of refusal, as the server's errors have them (platform/core/src/errors.ts). */
export type ErrorCode =
  | "invalid_input" | "unauthenticated" | "forbidden" | "not_found" | "conflict" | "precondition_failed"
  | "unsupported" | "not_enabled" | "not_configured" | "unavailable" | "rate_limited" | "internal";

/** A refusal as the server sends it. */
export interface ErrorBody {
  code: ErrorCode;
  message: string;
  detail?: { fields?: string[]; allowed?: Record<string, unknown[]>; scopes?: string[]; resource?: { type: string; id: string }; state?: string; [key: string]: unknown } | string;
  hint?: string;
  retryable?: boolean;
  retryAfter?: number;
}

/** A refusal, thrown by a call: the server's, or the client's own when the server could not be reached. */
export class WorkspaceApiError extends Error implements ErrorBody {
  readonly code: ErrorCode;
  readonly detail?: ErrorBody["detail"];
  readonly hint?: string;
  readonly retryable: boolean;
  readonly retryAfter?: number;
  /** The HTTP status, or 0 when no answer came. */
  readonly status: number;
  /** The key the call was sent with, to send it again with when its result is unknown. */
  readonly idempotencyKey?: string;
  /** The server's id of the request, to report an error with. */
  readonly requestId?: string;
  constructor(body: ErrorBody, status: number, more: { idempotencyKey?: string; requestId?: string } = {}) {
    super(body.message);
    this.name = "WorkspaceApiError";
    this.code = body.code;
    this.status = status;
    this.retryable = body.retryable ?? (body.code === "unavailable" || body.code === "rate_limited");
    if (body.detail !== undefined) this.detail = body.detail;
    if (body.hint !== undefined) this.hint = body.hint;
    if (body.retryAfter !== undefined) this.retryAfter = body.retryAfter;
    if (more.idempotencyKey) this.idempotencyKey = more.idempotencyKey;
    if (more.requestId) this.requestId = more.requestId;
  }
}

/** What a capability takes and answers with, as the generated types say. */
export interface CapabilityShape { input: unknown; output: unknown }
export type CapabilityMap = { [id: string]: CapabilityShape };

/** What the client must know of each capability at run time: whether a call changes something, and how it runs. */
export type CapabilityTable = { readonly [id: string]: { readonly kind: "query" | "command"; readonly execution: "inline" | "task" } };

export interface ClientOptions {
  /** The server's address, such as `https://workspace.example.com`. */
  server: string;
  /** An access token the workspace gave the app, or a function that answers one. None for a workspace of one's own. */
  token?: string | (() => string | Promise<string>);
  /** The `fetch` to send with: the platform's when absent. */
  fetch?: typeof fetch;
  /** How many times a call is sent again after no answer or a refusal marked retryable. 2 when absent. */
  retries?: number;
  /** How long one attempt may take, in milliseconds. 60 seconds when absent. */
  timeout?: number;
  /** How the client waits between attempts; for tests. */
  sleep?(ms: number): Promise<void>;
}

export interface CallOptions {
  /**
   * Names the call, so that sending it again does nothing twice and answers with the first answer. A command gets one
   * of its own when none is given; a query needs none.
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** An answer that is not JSON, such as a picture. */
export interface Binary { mimeType: string; bytes: Uint8Array }

export interface WorkspaceClient<C extends CapabilityMap> {
  /** Runs one capability by its id and answers with its output. */
  call<Id extends keyof C & string>(id: Id, input?: C[Id]["input"], options?: CallOptions): Promise<C[Id]["output"]>;
  /** Follows a task until it ends, asking `workspace.task.get` every `interval` milliseconds (1000 when absent). */
  wait(task: string, options?: { interval?: number; signal?: AbortSignal }): Promise<TaskEnd>;
}

/** A task that ended, as `workspace.task.get` answers. */
export interface TaskEnd { id: string; state: string; output?: unknown; error?: { code: string; message: string } }

const ENDED = new Set(["done", "failed", "cancelled"]);

/** A key for one call: random, in the letters the server takes. */
const newKey = () => typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/**
 * How long to wait before attempt `attempt + 1`: what the server said, or exponential backoff from one second, doubled
 * each time up to 32 seconds, with up to a second of jitter, as Google's APIs ask of their clients.
 */
export const backoff = (attempt: number, retryAfter?: number) => retryAfter !== undefined ? retryAfter * 1000 : Math.min(32_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 1000);

async function bodyOf(response: Response): Promise<unknown> {
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    const text = await response.text();
    return text ? JSON.parse(text) as unknown : null;
  }
  return { mimeType: type.split(";")[0], bytes: new Uint8Array(await response.arrayBuffer()) } satisfies Binary;
}

/**
 * A client of one server. `capabilities` tells it which calls are commands; a capability it does not know is taken to
 * be one, so that it is never sent twice without a key.
 */
export function createClient<C extends CapabilityMap>(options: ClientOptions, capabilities: CapabilityTable = {}): WorkspaceClient<C> {
  const send = options.fetch ?? fetch;
  const retries = options.retries ?? 2;
  const timeout = options.timeout ?? 60_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const base = options.server.replace(/\/+$/, "");

  async function call(id: string, input: unknown = {}, given: CallOptions = {}): Promise<unknown> {
    const command = capabilities[id]?.kind !== "query";
    const key = given.idempotencyKey ?? (command ? newKey() : undefined);
    const token = typeof options.token === "function" ? await options.token() : options.token;
    const headers: Record<string, string> = {
      "Content-Type": "application/json", Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { "Idempotency-Key": key } : {}),
    };
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        const signal = given.signal ? AbortSignal.any([given.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
        response = await send(`${base}/workspace-api/capabilities/${encodeURIComponent(id)}`, { method: "POST", headers, body: JSON.stringify(input ?? {}), signal });
      } catch (error) {
        if (given.signal?.aborted) throw error;
        if (attempt < retries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new WorkspaceApiError({
          code: "unavailable", retryable: true,
          message: command ? `${id} got no answer from ${base}, so whether it took effect is unknown.` : `${id} got no answer from ${base}.`,
          hint: command ? `Send it again with the idempotency key ${key}: if the first call took effect, the answer is its result and nothing is done twice.` : "Send it again once the server answers.",
        }, 0, key ? { idempotencyKey: key } : {});
      }
      const requestId = response.headers.get("x-request-id") ?? undefined;
      const body = await bodyOf(response).catch(() => undefined);
      if (response.ok) return body;
      const refusal = body && typeof body === "object" && "code" in body ? body as ErrorBody
        : { code: response.status === 401 ? "unauthenticated" : response.status === 429 ? "rate_limited" : response.status >= 500 ? "unavailable" : "internal", message: `${id} was refused with ${response.status}.` } satisfies ErrorBody;
      const error = new WorkspaceApiError(refusal, response.status, { ...(key ? { idempotencyKey: key } : {}), ...(requestId ? { requestId } : {}) });
      if (!error.retryable || attempt >= retries) throw error;
      await sleep(backoff(attempt, error.retryAfter ?? (Number(response.headers.get("retry-after")) || undefined)));
    }
  }

  return {
    call: call as WorkspaceClient<C>["call"],
    async wait(task, { interval = 1000, signal } = {}) {
      for (;;) {
        const view = await call("workspace.task.get", { id: task }, { ...(signal ? { signal } : {}) }) as TaskEnd;
        if (ENDED.has(view.state)) return view;
        await sleep(interval);
      }
    },
  };
}

/**
 * The capabilities as nested functions, `client.drive.folder.create(input)`, beside `call`: each id's parts are the
 * path to its function. The generated types describe the tree.
 */
export function withTree<C extends CapabilityMap, Tree>(client: WorkspaceClient<C>, capabilities: CapabilityTable): WorkspaceClient<C> & Tree {
  const tree: Record<string, unknown> = { ...client };
  for (const id of Object.keys(capabilities)) {
    const parts = id.split(".");
    let node = tree;
    let fits = true;
    for (const part of parts.slice(0, -1)) {
      const next = node[part];
      if (next === undefined) node[part] = {};
      else if (typeof next !== "object" || next === null) { fits = false; break; }
      node = node[part] as Record<string, unknown>;
    }
    const last = parts[parts.length - 1];
    // A name the tree already uses for something else stays reachable through `call`.
    if (fits && node[last] === undefined) node[last] = (input?: unknown, options?: CallOptions) => client.call(id as keyof C & string, input as never, options);
  }
  return tree as WorkspaceClient<C> & Tree;
}
