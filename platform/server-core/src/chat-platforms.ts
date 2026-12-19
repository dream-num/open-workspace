import type { ChatPlatformConnector, PlatformCredentialRequest, PlatformCredentials, PlatformDelivery, PlatformRequest, PlatformResponse, PlatformSupport } from "@open-workspace/core/chat-platform";
import type { ChatConversations, ChatWebhook } from "@open-workspace/core/chat-platform-targets";
import type { KeptConnectionEnd, OpenOutsideSocket } from "./kept-connections.ts";
import { token } from "./module.ts";

/**
 * One installation's connection as its holder opens it (BRG-061): the installation's credentials, where the last
 * holder left it, and the ways back into the workspace. A native gateway supplies verifiable deliveries. A socket
 * alternative supplies events authenticated by its session and the worker's current installation key. Both use
 * the receiver's installation checks and claim a delivery once before handing it over.
 */
export interface KeptChatSession {
  /** The platform's id of the installation. */
  installation: string;
  /** The bot identified by the sending credentials, to compare with the event recipient where provided. */
  botUserId?: string;
  credentials: PlatformCredentials;
  /** Current installation consent for ordinary messages. A change requires a new provider session. */
  privateChannelMessages?: boolean;
  /** What the connection left when it last connected, handed a delivery over or ended, on this machine or another. */
  resume?: string;
  signal: AbortSignal;
  socket: OpenOutsideSocket;
  /** Sends a request the connector built with the installation's bearer, through the guarded outside transport. */
  send(request: Extract<PlatformRequest, { kind: "request" }>): Promise<PlatformResponse>;
  /** Exchanges the app credentials for a temporary socket URL. No queued requests or stored URLs. */
  bootstrap?(request: PlatformCredentialRequest): Promise<PlatformResponse>;
  now(): number;
  /** The connection receives; `resume` is where a following one resumes from. `notes` are what the platform said of
   * the app that an administrator should know (`keptConnectionNotes`), where the connection asked. */
  connected(resume: string, notes?: string[]): Promise<void>;
  /** Hands one delivery to the receiver with where a following connection resumes after it, once it is taken. Throws
   * where the receiver did not take it; the connection then ends and resumes from the last delivery taken. */
  deliver(delivery: PlatformDelivery, resume: string, acknowledge?: () => void): Promise<void>;
  /** Where a following connection resumes, after what was received and passed over without a delivery. */
  progress(resume: string): Promise<void>;
}

/** Why a held connection ended. */
export interface KeptChatEnd extends KeptConnectionEnd {
  /** Where the next connection resumes: a new value, `null` to start anew, or absent to keep what was left. */
  resume?: string | null;
  /** The platform refused the credentials: the installation is turned off as revoked, as a refused send turns it. */
  refused?: boolean;
}

/** Present on a platform that delivers only over a connection the receiver opens, such as Discord's Gateway. */
export interface KeptChatConnection {
  /** Holds one installation's connection until it ends or `session.signal` aborts. Aborted because the connection is no
   * longer wanted (`signal.reason` `unwanted`: the installation was turned off, removed or given other credentials), it
   * ends the platform's session too; otherwise it leaves the session for the next holder to resume. */
  hold(session: KeptChatSession): Promise<KeptChatEnd>;
}

export interface ChatPlatform {
  platform: string;
  supports: Readonly<PlatformSupport>;
  /** Without a bot user id the connector can generate a manifest and read setup challenges. */
  connect(botUserId?: string): ChatPlatformConnector;
  /** After verification, identifies the destination of an event, even one the connector ignored. */
  installation(delivery: PlatformDelivery): string | undefined;
  /** Where its app reaches conversations an administrator adds as targets (BRG-002): a pasted link and, where the app may, names. */
  conversations?: ChatConversations;
  /** Where the platform delivers over a connection the workspace keeps: its installations have no address, and the
   * workers hold one connection for each that is active (BRG-061). */
  keep?: KeptChatConnection;
  /** An optional alternative to HTTP, selected independently for each installation. */
  socket?: { connect: ChatPlatform["connect"]; keep: KeptChatConnection };
}

export function chatPlatforms() {
  const entries = new Map<string, ChatPlatform>();
  // Incoming webhooks post to one conversation without an app (BRG-001), so a platform may have one without an installation.
  const webhooks = new Map<string, ChatWebhook>();
  return {
    registerWebhook(webhook: ChatWebhook) {
      if (webhooks.has(webhook.platform)) throw new Error(`The webhook of ${webhook.platform} is already registered.`);
      webhooks.set(webhook.platform, webhook);
    },
    webhook: (platform: string) => webhooks.get(platform),
    webhooks: () => [...webhooks.values()],
    register(entry: ChatPlatform) {
      if (entries.has(entry.platform)) throw new Error(`Chat platform ${entry.platform} is already registered.`);
      entries.set(entry.platform, entry);
    },
    get(platform: string, socketMode = false): ChatPlatform | undefined {
      const entry = entries.get(platform);
      if (!socketMode) return entry;
      return entry?.socket && { ...entry, ...entry.socket };
    },
    /** What an administrator chooses from: each platform, what it supports and the credentials its connector declares. */
    list: () => Array.from(entries.values(), ({ platform, supports, connect, keep, conversations, socket }) => {
      const { credentials, installationFrom, privateMessage } = connect();
      return { platform, supports, ...(socket ? { socketCredentials: socket.connect().credentials } : {}), credentials: credentials.map(({ id, secret }) => ({ id, secret })), ...(installationFrom === undefined ? {} : { installationFrom }),
        ...(privateMessage || conversations?.privateEvents ? { privatePairing: true } : {}), ...(keep ? { keptConnection: true } : {}) };
    }),
  };
}
export const CHAT_PLATFORMS = token<ReturnType<typeof chatPlatforms>>("workspace.chat-platforms", "registered chat platform connectors");

/** Lifecycle shared by callback alternatives. The existing worker lease owns retries. Keep dispatches in
 * arrival order and never surface a provider error containing its temporary, credentialed socket URL. */
export function holdChatSocket(session: KeptChatSession, url: string, hosts: string[], start: (channel: {
  send(data: string | Uint8Array): void;
  end(reason: string): void;
  timeout(ms: number, action: () => void): void;
}) => {
  open?(): Promise<void>;
  frame(data: string | Uint8Array): Promise<void>;
}): Promise<KeptChatEnd> {
  let resolve!: (end: KeptChatEnd) => void;
  const promise = new Promise<KeptChatEnd>(done => { resolve = done; });
  let socket: ReturnType<OpenOutsideSocket> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let queued = 0;
  let chain = Promise.resolve();
  function end(reason: string) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    session.signal.removeEventListener("abort", abort);
    resolve({ reason });
    socket?.close(1000);
  }
  const abort = () => end("dropped");
  function timeout(ms: number, action: () => void) {
    clearTimeout(timer);
    if (!closed) timer = setTimeout(action, ms);
  }
  const handler = start({
    end, timeout,
    send(data) {
      if (!socket || closed) return;
      try {
        if (typeof data === "string") socket.send(data);
        else if (socket.sendBinary) socket.sendBinary(data);
        else end("rejected");
      } catch { end("dropped"); }
    },
  });
  function enqueue(next: () => Promise<void>, size: number) {
    if (closed) return;
    // Bound the backlog while the receiver is committing a delivery. Unacknowledged frames can be retried.
    // Include an allowance for the queued promise even when a frame has an empty payload.
    size += 512;
    queued += size;
    if (queued > 4 * 1024 * 1024) return end("dropped");
    chain = chain.then(async () => {
      if (!closed) await next();
      queued -= size;
    }).catch(() => end("dropped"));
  }
  const frame = (data: string | Uint8Array) => enqueue(() => handler.frame(data), typeof data === "string" ? Buffer.byteLength(data) : data.byteLength);
  if (session.signal.aborted) abort();
  else {
    session.signal.addEventListener("abort", abort, { once: true });
    timeout(30_000, () => end("unreachable"));
    try {
      socket = session.socket(url, {
        open: () => { if (handler.open) enqueue(handler.open, 0); },
        message: frame, binary: frame, close: () => end("dropped"),
      }, hosts);
    } catch { end("unreachable"); }
  }
  return promise;
}
