import type { SignalingLive } from "@open-workspace/core/call-agent";
import {
  SIGNALING_ROUTE, signalingProtocols, signalingVersionOf,
  type SignalingError, type SignalingEvent, type SignalingMethod, type SignalingPayloads, type SignalingServerMessage,
} from "@open-workspace/core/call-signaling";

/*
 * The page's end of a call's signaling (platform/core/src/call-signaling.ts; RTC-029, RTC-034): one WebSocket, on
 * which every request is answered by its `requestId`, and the server says what changed in the call's media.
 *
 * - A request that makes something carries an `operationId` its caller keeps: sent again after a lost answer or a
 *   lost connection, it answers the object the first one made, so nothing is made twice.
 * - An answer that does not come within the time limit fails the request as `unavailable`: whether the server did
 *   the thing is not known, and the same operation is what asks again.
 * - A refusal is an error with the server's code and reason. Nothing here guesses at what a refusal meant.
 */

/** What a WebSocket has that this needs: the browser's own, or a test's. */
export interface SignalingSocket {
  readonly protocol: string;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** A request the server refused, or one that got no answer. */
export class SignalingRefused extends Error {
  readonly code: SignalingError["code"];
  readonly reason?: SignalingError["reason"];
  readonly retryable?: boolean;
  constructor(error: SignalingError) {
    super(error.message);
    this.code = error.code;
    if (error.reason) this.reason = error.reason;
    if (error.retryable !== undefined) this.retryable = error.retryable;
  }
}

export interface SignalingOptions {
  /** The call, the endpoint and the media epoch the join answered. */
  callId: string;
  endpointId: string;
  mediaEpoch: number;
  /** What changed in the call, as the server says it, in order. */
  onChanges(event: SignalingEvent): void;
  /** Live messages of the call: an agent's state, who hears the room, the captions this person reads (MA2). Hints, at most once. */
  onLive?(event: SignalingLive): void;
  /** The connection ended: with the server's reason when it ended the session, without one when it was lost. */
  onClosed(error?: SignalingError): void;
  /** How long a request waits for its answer, in milliseconds. */
  timeoutMs?: number;
  /** Opens the socket: the browser's WebSocket at the workspace's own address, unless a test gives another. */
  socket?(route: string, protocols: string[]): SignalingSocket;
  /** Makes ids for requests and operations. */
  id?(): string;
}

export interface Signaling {
  /** The epoch requests are sent under: set when the server says the media was placed again. */
  mediaEpoch: number;
  readonly callId: string;
  readonly endpointId: string;
  /** Resolves once the connection is open, and rejects when it could not be opened. */
  opened: Promise<void>;
  request<Method extends SignalingMethod>(method: Method, payload: SignalingPayloads[Method]["request"], operationId?: string): Promise<SignalingPayloads[Method]["result"]>;
  close(): void;
}

const browserSocket = (route: string, protocols: string[]): SignalingSocket =>
  new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${route}`, protocols) as unknown as SignalingSocket;
const newId = () => globalThis.crypto.randomUUID();

export function openSignaling(options: SignalingOptions): Signaling {
  const { timeoutMs = 10_000, id = newId } = options;
  const socket = (options.socket ?? browserSocket)(SIGNALING_ROUTE, signalingProtocols.map(entry => entry.protocol));
  const waiting = new Map<string, { resolve(result: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let closed = false;
  let ended: SignalingError | undefined;
  const lost = (): SignalingError => ({ code: "unavailable", message: "The connection to the call was lost.", retryable: true });

  function finish(error?: SignalingError) {
    if (closed) return;
    closed = true;
    for (const [, request] of waiting) { clearTimeout(request.timer); request.reject(new SignalingRefused(error ?? lost())); }
    waiting.clear();
    options.onClosed(error);
  }
  const opened = new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new SignalingRefused(lost()));
    socket.onclose = () => { reject(new SignalingRefused(ended ?? lost())); finish(ended); };
  });
  // A caller that does not wait for `opened` learns of a failure from its first request instead.
  opened.catch(() => undefined);
  socket.onmessage = (event) => {
    let message: SignalingServerMessage;
    try { message = JSON.parse(String(event.data)) as SignalingServerMessage; } catch { return; }
    if (!message || typeof message !== "object" || message.version !== signalingVersionOf(socket.protocol)) return;
    if ("event" in message) {
      if (message.event === "closed") ended = message.error;
      // A message this version does not know is passed over, as the protocol says of additions.
      else if (message.event === "changes" && Array.isArray(message.changes)) options.onChanges(message);
      else if ((message as { event: string }).event === "live" && Array.isArray((message as unknown as SignalingLive).messages)) options.onLive?.(message as unknown as SignalingLive);
      return;
    }
    const request = waiting.get(message.requestId);
    if (!request) return;
    waiting.delete(message.requestId);
    clearTimeout(request.timer);
    if (message.error) request.reject(new SignalingRefused(message.error));
    else request.resolve(message.result);
  };

  const signaling: Signaling = {
    mediaEpoch: options.mediaEpoch, callId: options.callId, endpointId: options.endpointId, opened,
    async request(method, payload, operationId = id()) {
      await opened;
      if (closed) throw new SignalingRefused(ended ?? lost());
      const requestId = id();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(requestId);
          reject(new SignalingRefused({ code: "unavailable", message: "The call did not answer in time.", retryable: true }));
        }, timeoutMs);
        waiting.set(requestId, { resolve: resolve as (result: unknown) => void, reject, timer });
        socket.send(JSON.stringify({ version: signalingVersionOf(socket.protocol), requestId, operationId, callId: options.callId, endpointId: options.endpointId, mediaEpoch: signaling.mediaEpoch, method, payload }));
      });
    },
    close() {
      if (closed) return;
      socket.close(1000);
      finish();
    },
  };
  return signaling;
}
