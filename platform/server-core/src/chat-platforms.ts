import type { ChatPlatformConnector, PlatformCredentials, PlatformDelivery, PlatformRequest, PlatformResponse, PlatformSupport } from "@open-workspace/core/chat-platform";
import type { ChatConversations, ChatWebhook } from "@open-workspace/core/chat-platform-targets";
import type { KeptConnectionEnd, OpenOutsideSocket } from "./kept-connections.ts";
import { token } from "./module.ts";

/**
 * One installation's connection as its holder opens it (BRG-061): the installation's credentials, where the last
 * holder left it, and the ways back into the workspace. Whatever the connection receives goes to `deliver` as a
 * delivery the connector's `verify` accepts with the same credentials, so the receiver takes it as it takes one that
 * came over HTTP: verified, read, claimed once by its delivery id and handed over.
 */
export interface KeptChatSession {
  /** The platform's id of the installation. */
  installation: string;
  credentials: PlatformCredentials;
  /** Current installation consent for ordinary messages. A change requires a new provider session. */
  privateChannelMessages?: boolean;
  /** What the connection left when it last connected, handed a delivery over or ended, on this machine or another. */
  resume?: string;
  signal: AbortSignal;
  socket: OpenOutsideSocket;
  /** Sends a request the connector built with the installation's bearer, through the guarded outside transport. */
  send(request: Extract<PlatformRequest, { kind: "request" }>): Promise<PlatformResponse>;
  now(): number;
  /** The connection receives; `resume` is where a following one resumes from. `notes` are what the platform said of
   * the app that an administrator should know (`keptConnectionNotes`), where the connection asked. */
  connected(resume: string, notes?: string[]): Promise<void>;
  /** Hands one delivery to the receiver with where a following connection resumes after it, once it is taken. Throws
   * where the receiver did not take it; the connection then ends and resumes from the last delivery taken. */
  deliver(delivery: PlatformDelivery, resume: string): Promise<void>;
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
    get: (platform: string) => entries.get(platform),
    /** What an administrator chooses from: each platform, what it supports and the credentials its connector declares. */
    list: () => Array.from(entries.values(), ({ platform, supports, connect, keep, conversations }) => {
      const { credentials, installationFrom, privateMessage } = connect();
      return { platform, supports, credentials: credentials.map(({ id, secret }) => ({ id, secret })), ...(installationFrom === undefined ? {} : { installationFrom }),
        ...(privateMessage || conversations?.privateEvents ? { privatePairing: true } : {}), ...(keep ? { keptConnection: true } : {}) };
    }),
  };
}
export const CHAT_PLATFORMS = token<ReturnType<typeof chatPlatforms>>("workspace.chat-platforms", "registered chat platform connectors");
