import type { ChatPlatformConnector, PlatformIgnoreReason, PlatformPrivateMessage, PlatformLink, PlatformMention, PlatformSpeaker } from "@open-workspace/core/chat-platform";
import type { ChatConversations } from "@open-workspace/core/chat-platform-targets";
import type { ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { token } from "@open-workspace/server-core/module";

/** A credential as an installation keeps it: a secret by its reference in the secret store, any other value as it is. */
export type StoredCredential = { ref: string } | { value: string };

export interface StoredInstallation extends Omit<ChatInstallation, "installation" | "credentials" | "manifest" | "requestUrl" | "socketMode"> {
  workspace: string;
  /** The platform's id of the installation, or its placeholder until that is known (`installationPlaceholder`). */
  installation: string;
  /** By the ids the platform's connector declares. */
  credentials: Record<string, StoredCredential>;
  /** For a connector with `tenant`: the platform's organization the first verified delivery named, which every later
   * one must name. It goes with the installation's id: another id is another app, still to be heard from. */
  tenant?: string;
  /** Only outside posts written since the current administrator consent may enter Chat. */
  privateChannelSince?: number;
}

// A public transport setting in the existing installation settings map. Absent on legacy HTTP installations.
// The key is reserved and is never accepted as an administrator-supplied credential.
const socketSetting = "$socketMode";
export function usesSocket(row: StoredInstallation) {
  return Object.hasOwn(row.credentials, socketSetting);
}
export function setSocketMode(row: StoredInstallation, enabled: boolean) {
  if (enabled) row.credentials[socketSetting] = { value: "true" };
  else delete row.credentials[socketSetting];
}

/**
 * Where a platform takes the installation's id from a credential, the installation is kept under this id of the
 * server's own until that credential is entered. It is the row's own and is never shown, answered or delivered to.
 */
export const installationPlaceholder = (id: string) => "pending:" + id;
/** The platform's id of the installation, or nothing while it is not known yet. */
export const knownInstallation = (row: Pick<StoredInstallation, "id" | "installation">) =>
  row.installation === installationPlaceholder(row.id) ? undefined : row.installation;

/** Public connector settings passed to provider response readers. Secret values never enter a parser. */
export function publicPlatformSettings(row: StoredInstallation) {
  return Object.fromEntries(Object.entries(row.credentials).flatMap(([key, entry]) => key !== socketSetting && "value" in entry ? [[key, entry.value]] : [])) as Record<string, string>;
}

/** A bot installed in multiple company servers uses its administrator's public allowlist. */
export function inAppWorkspace(connector: ChatConversations, app: StoredInstallation, workspace?: string) {
  if (connector.privateEvents?.workspace) {
    const setting = app.credentials[connector.privateEvents.workspace.setting];
    return Boolean(setting && "value" in setting && workspace && connector.privateEvents.workspace.includes(setting.value, workspace));
  }
  if (connector.mentionAccess) {
    const setting = app.credentials[connector.mentionAccess.workspaceSetting];
    return Boolean(workspace && setting && "value" in setting && connector.mentionAccess.includes(setting.value, workspace));
  }
  const known = knownInstallation(app);
  return workspace === undefined || known === undefined || workspace === known;
}

/** An installation that is not off receives once every credential its connector declares and the bot's id are there. */
export function enabledState(row: StoredInstallation, connector: Pick<ChatPlatformConnector, "credentials">) {
  return connector.credentials.every(({ id }) => row.credentials[id] !== undefined) && row.botUserId ? "active" : "pending";
}

export interface StoredChatDelivery {
  installationId: string;
  deliveryId: string;
  receivedAt: number;
  outcome: "mention" | "private_message" | "feedback" | "stance" | PlatformIgnoreReason;
  privateMessage?: { rule: string; version: number; installationRevision: number; message: PlatformPrivateMessage };
  mention?: PlatformMention;
  state: "handed" | "ignored";
}

/**
 * Where an installation's kept connection stands (BRG-061), written by the worker process that holds it. Every write
 * after the first names that holder, so that one which was cut off and replaced cannot overwrite its successor.
 */
export interface StoredConnection {
  installationId: string;
  /** The process that holds it, as its lease names it. */
  holder: string;
  /** The fence of that process's lease: when it took it, in the database's time. A later holder's is greater. */
  fence: number;
  state: "connected" | "reconnecting";
  reason?: string;
  /** When the state began. */
  since: number;
  /** What the connection left to resume from, the connector's own: never shown, never answered. */
  resume?: string;
  /** What the platform said of the app that an administrator should know (`keptConnectionNotes`). */
  notes?: string[];
  updatedAt: number;
}

export interface PlatformLinkAddress {
  organization: string;
  speaker: PlatformSpeaker;
  expiresAt: number;
}

export interface PlatformMessagePair { installation: string; conversation: string; rule: string; outside: string; native: string }
export const privateParentKey = (rule: string, conversation: string, outside: string) => JSON.stringify([rule, conversation, outside]);

export interface ChatPlatformRepository {
  pairByOutside(installation: string, conversation: string, rule: string, outside: string): Promise<string | undefined>;
  pairByNative(installation: string, conversation: string, rule: string, native: string): Promise<string | undefined>;
  addPair(pair: PlatformMessagePair): Promise<boolean>;
  privateReplies(installation: string, parent: string, after: string): Promise<string[]>;
  retainedPrivatePosts(installation: string, after: string, limit: number): Promise<string[]>;
  /** Creates or relinks a revoked speaker. An active link cannot be replaced. */
  createLink(organization: string, speaker: PlatformSpeaker, account: string, now: number): Promise<boolean>;
  links(organization: string, account?: string): Promise<PlatformLink[]>;
  /** Atomically resolves an active link and records its use. */
  useLink(organization: string, speaker: PlatformSpeaker, now: number): Promise<PlatformLink | undefined>;
  revokeLink(organization: string, speaker: PlatformSpeaker, account: string, now: number): Promise<boolean>;
  issueLinkAddress(tokenHash: string, address: PlatformLinkAddress): Promise<boolean>;
  linkAddress(organization: string, tokenHash: string, now: number): Promise<PlatformLinkAddress | undefined>;
  /** Consume and create the link inside the same atomically callback. */
  takeLinkAddress(organization: string, speaker: PlatformSpeaker, tokenHash: string, now: number): Promise<boolean>;
  installations(workspace: string): Promise<StoredInstallation[]>;
  installation(workspace: string, id: string): Promise<StoredInstallation | undefined>;
  destination(platform: string, installation: string): Promise<StoredInstallation | undefined>;
  create(row: StoredInstallation): Promise<boolean>;
  /** Also changes the platform's id of the installation, which the caller has checked no other installation has. */
  update(row: StoredInstallation): Promise<void>;
  remove(workspace: string, id: string): Promise<void>;
  /** The active installations whose platform's id is known, on these platforms, in every organization. */
  activeOn(platforms: readonly string[]): Promise<StoredInstallation[]>;
  connection(installationId: string): Promise<StoredConnection | undefined>;
  /**
   * Makes `holder` the holder of an installation's connection under `fence`, starting, and keeps what is left to
   * resume from; answers nothing, and changes nothing, where a holder with a later fence has it.
   */
  holdConnection(installationId: string, holder: string, fence: number, at: number): Promise<StoredConnection | undefined>;
  /** Writes the row while its holder still holds the connection under the same fence; answers whether it did. */
  setConnection(row: StoredConnection): Promise<boolean>;
  claim(row: StoredChatDelivery): Promise<boolean>;
  /** Takes a signature that covers its time and not the body (DingTalk's) for the first delivery that carries it, by
   * its hash. False when the installation took it already. Kept and purged with the deliveries. */
  takeSignature(installationId: string, signatureHash: string, receivedAt: number): Promise<boolean>;
  delivery(installationId: string, deliveryId: string): Promise<StoredChatDelivery | undefined>;
  /** The organizations with kept deliveries or taken signatures, which `purge` removes once they are old. */
  workspacesWithDeliveries(): Promise<string[]>;
  purge(workspace: string, before: number): Promise<void>;
  atomically<T>(change: (store: ChatPlatformRepository) => Promise<T>): Promise<T>;
}

export const CHAT_PLATFORM_REPOSITORY = token<ChatPlatformRepository>("identity.chat-platform-repository", "chat installations and their received deliveries");

export const platformLinkLifetime = {
  key: "identity.platform.linkLifetimeMinutes", version: 1, type: "integer", label: "Chat account link lifetime in minutes",
  description: "How long a speaker's one-time confirmation address stays valid. The ten-minute default follows RFC 6749 section 4.1.2.",
  default: 10, minimum: 1, scopes: ["organization"], effect: "live",
} satisfies ConfigDefinition;

export const platformTaskInputHours = {
  key: "identity.platform.taskInputHours", version: 1, type: "integer", label: "Hours a chat task waits for its person's answer",
  description: "How long the Workspace Agent's task from a chat platform mention waits for its person to answer the question it asks before it is stopped. The 24-hour default is the one a mention in the workspace's Chat waits (automation.mentionInputHours); Google Chat apps publish no such figure.",
  default: 24, minimum: 1, maximum: 168, scopes: ["organization"], effect: "live",
} satisfies ConfigDefinition;

export const chatDeliveryRetention = {
  key: "identity.platform.deliveryRetentionDays", version: 1, type: "integer", label: "Chat delivery retention in days",
  description: "How long to keep signed chat deliveries and their mention text for this organization.",
  default: 7, minimum: 1, scopes: ["organization"], effect: "live",
} satisfies ConfigDefinition;

export async function purgeChatDeliveries(store: ChatPlatformRepository, settings: ConfigurationService, now: number) {
  for (const organization of await store.workspacesWithDeliveries()) {
    const days = await settings.value<number>(chatDeliveryRetention.key, { organization }) ?? chatDeliveryRetention.default;
    await store.purge(organization, now - days * 86_400_000);
  }
}
