import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { chatEventsPath, chatPlatformCapabilities as ops, chatPlatformEvents, validInstallationId, type ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { chatPlatforms } from "@open-workspace/server-core/chat-platforms";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { Identity } from "@open-workspace/server-core/identity";
import { forgetCredential, readCredentials, sendable, sendingMark, shownCredentials } from "./chat-platform-credentials.ts";
import { provisionPlatformInstallationGrant } from "./chat-platform-grants.ts";
import type { PlatformGrantRepository } from "./chat-platform-grants-repository.ts";
import type { AccountsRepository } from "./repository.ts";
import type { AppsRepository } from "./apps-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";
import type { KeptChat } from "./chat-platform-connections.ts";
import { enabledState, installationPlaceholder, knownInstallation, setSocketMode, usesSocket, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";

export interface ChatPlatformServices {
  repository: ChatPlatformRepository;
  grants?: PlatformGrantRepository;
  apps?: AppsRepository;
  configuration?: ConfigurationService;
  accounts: AccountsRepository;
  identity: Identity;
  platforms: ReturnType<typeof chatPlatforms>;
  secrets: SecretStore;
  events: Events;
  now(): number;
}

function checkManualId(connector: ChatPlatformConnector, botUserId?: string) {
  if (botUserId !== undefined && (connector.supports.identify || connector.bot !== undefined)) {
    throw new WorkspaceError("invalid_input", "This platform identifies the bot from its credentials.");
  }
}

export function installationCapabilities(chat: ChatPlatformServices & { sender: ChatPlatformSender; kept?: KeptChat }, config: ServerContext["config"]): Capability[] {
  const { repository, platforms, secrets, events, now, sender, kept } = chat;
  function view(row: StoredInstallation): ChatInstallation {
    const entry = platforms.get(row.platform, usesSocket(row));
    if (!entry) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
    const installation = knownInstallation(row);
    let requestUrl: string | undefined;
    // A platform that delivers over a connection the workers keep needs no address, public or not (BRG-061).
    if (!entry.keep) {
      const origin = config.url && new URL(config.url);
      const fixture = config.testing && row.platform === "test-chat" && origin && origin.protocol === "http:" && origin.hostname === "127.0.0.1";
      if (!origin || (origin.protocol !== "https:" && !fixture)) throw new WorkspaceError("not_configured", "Set WORKSPACE_URL to the public HTTPS address for platform events.");
      // An address is shown only once the installation's id is known, so that nobody copies one that will change.
      requestUrl = installation === undefined ? undefined : new URL(chatEventsPath(row.platform, installation), origin).href;
    }
    const connector = entry.connect();
    return { id: row.id, platform: row.platform, installation, appName: row.appName,
      ...(usesSocket(row) && { socketMode: true }),
      ...(row.privateChannelMessages && { privateChannelMessages: true }),
      manifest: connector.manifest({ privateChannelMessages: row.privateChannelMessages, appName: row.appName, installation, revision: row.updatedAt, requestUrl }), requestUrl, botUserId: row.botUserId,
      state: row.state, verifiedAt: row.verifiedAt, reason: row.reason, revokedAt: row.revokedAt,
      credentials: shownCredentials(connector, row),
      createdAt: row.createdAt, updatedAt: row.updatedAt, createdBy: row.createdBy };
  }
  function admin<Input>(definition: CapabilityDefinition, change: (input: Input, as: ExecutionContext) => unknown): Capability {
    return { definition, run(input, as) {
      if (!administers(as.role) && !as.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only an organization administrator can manage chat platforms.");
      return change(input as Input, as);
    } };
  }
  const changed = (as: ExecutionContext, row: StoredInstallation, change: string) => events.publish(as, chatPlatformEvents.changed.type,
    { id: row.id, platform: row.platform, installation: knownInstallation(row), change }, { subject: row.id });
  async function existing(store: ChatPlatformRepository, as: ExecutionContext, id: string) {
    const row = await store.installation(as.workspace, id);
    if (!row) throw new WorkspaceError("not_found", "There is no such chat installation in this organization.");
    return row;
  }
  /** The view with where its kept connection stands, on a platform that has one. */
  async function shown(row: StoredInstallation): Promise<ChatInstallation> {
    const shownRow = view(row);
    const connection = await kept?.connectionOf(row);
    return connection ? { ...shownRow, connection } : shownRow;
  }
  return [
    admin(ops.platforms, () => platforms.list()),
    admin(ops.list, async (_input, as) => Promise.all((await repository.installations(as.workspace)).map(shown))),
    admin<{ platform: string; socketMode?: boolean; installation?: string; botUserId?: string; appName?: string }>(ops.create, async (input, as) => {
      const entry = platforms.get(input.platform, input.socketMode);
      if (!entry) throw new WorkspaceError("not_found", "This chat platform is not registered.");
      const connector = entry.connect();
      checkManualId(connector, input.botUserId);
      // An id the platform takes from a credential is entered once, as that credential.
      if (connector.installationFrom !== undefined && input.installation !== undefined) {
        throw new WorkspaceError("invalid_input", `This platform takes the installation id from the credential ${connector.installationFrom}. Enter it with the credentials.`);
      }
      if (connector.installationFrom === undefined && input.installation === undefined) {
        throw new WorkspaceError("invalid_input", "Name the platform's installation id.");
      }
      const at = now(), local = randomUUID();
      const row: StoredInstallation = { id: local, workspace: as.workspace, platform: input.platform, installation: input.installation ?? installationPlaceholder(local),
        appName: input.appName ?? "Open Workspace", botUserId: input.botUserId, state: "pending", credentials: {}, createdAt: at, updatedAt: at, createdBy: as.actor.id };
      if (input.socketMode) setSocketMode(row, true);
      const installation = await shown(row);
      return repository.atomically(async store => {
        if (!await store.create(row)) throw new WorkspaceError("conflict", "This platform installation is already registered.");
        await provisionPlatformInstallationGrant(chat, row);
        await changed(as, row, "created");
        return { installation, requestUrl: installation.requestUrl, manifest: installation.manifest };
      });
    }),
    admin<{ id: string; socketMode?: boolean; state?: "on" | "off"; privateChannelMessages?: boolean; credentials?: Record<string, string>; botUserId?: string }>(ops.update, async (input, as) => {
      const before = await existing(repository, as, input.id);
      const switching = input.socketMode !== undefined && input.socketMode !== usesSocket(before);
      if (switching && !platforms.get(before.platform)?.socket) throw new WorkspaceError("unsupported", "This platform has no alternative transport.");
      const profile = platforms.get(before.platform, input.socketMode ?? usesSocket(before));
      if (!profile) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
      const connector = profile.connect(before.botUserId);
      if (input.privateChannelMessages !== undefined && !connector.privateMessage && !platforms.get(before.platform)?.conversations?.privateEvents) throw new WorkspaceError("unsupported", "This installation cannot receive ordinary private-channel messages.");
      if (input.botUserId !== undefined) checkManualId(connector, input.botUserId);
      if (switching && (input.credentials || input.botUserId || input.state)) {
        throw new WorkspaceError("invalid_input", "Change the connection before entering credentials.");
      }
      if (switching) {
        // Check that the new method is usable before removing any secret from the previous method.
        const preview = { ...before, credentials: { ...before.credentials } };
        setSocketMode(preview, Boolean(input.socketMode));
        view(preview);
      }
      const entered = input.credentials ?? {};
      const fields = new Map(connector.credentials.map(field => [field.id, field]));
      for (const id of Object.keys(entered)) {
        if (!fields.has(id)) throw new WorkspaceError("invalid_input", "This platform declares no credential with that id.");
      }
      // The bot is whoever the platform says these credentials send as, so it is asked again whenever one of them is entered.
      const sending = connector.sendsWith.some(id => Object.hasOwn(entered, id));
      let botUserId = input.botUserId;
      let revoked = false;
      let retry: RetryLater | WorkspaceError | undefined;
      // Identify with the incoming credentials before opening the installation's database write transaction.
      if (sending) {
        const merged = { ...await readCredentials(secrets, connector, before), ...entered };
        // Until everything requests are sent with is there, nobody can be asked.
        if (connector.sendsWith.every(id => merged[id] !== undefined)) {
          try {
            const result = await sender.identify(before, merged);
            if ("botUserId" in result) botUserId = result.botUserId;
            else if ("failed" in result) {
              if (result.failed !== "revoked") throw new WorkspaceError("invalid_input", "The platform could not identify a bot for these credentials.");
              revoked = true;
            }
          } catch (error) {
            // A rate limit, or the platform saying it cannot answer now (RetryLater, `unavailable`), queues identification.
            if (!(error instanceof RetryLater || (error instanceof WorkspaceError && error.code === "rate_limited"))) throw error;
            retry = error;
          }
        }
      }
      return repository.atomically(async store => {
        const row = await existing(store, as, input.id);
        if (usesSocket(row) !== usesSocket(before)) throw new WorkspaceError("conflict", "The connection changed. Reload the installation.");
        if (switching) {
          for (const { id } of sender.connector(row).credentials) {
            if (!fields.has(id)) await forgetCredential(secrets, row, id);
          }
          setSocketMode(row, Boolean(input.socketMode));
          row.verifiedAt = undefined;
        }
        if (sending && sendingMark(connector, row) !== sendingMark(connector, before)) {
          throw new WorkspaceError("conflict", "The credentials changed while the platform was identifying the bot. Try again.");
        }
        const priorState = row.state;
        if (input.privateChannelMessages !== undefined) row.privateChannelMessages = input.privateChannelMessages;
        const from = connector.installationFrom;
        if (from !== undefined && Object.hasOwn(entered, from) && entered[from] !== row.installation) {
          const named = entered[from];
          if (!validInstallationId(named)) throw new WorkspaceError("invalid_input", `The ${from} cannot be an installation id.`);
          const other = await store.destination(row.platform, named);
          if (other) throw new WorkspaceError("conflict", `Another installation already has this ${from}.`);
          // Another app is another destination: its first verified request is still to come.
          row.installation = named;
          row.verifiedAt = undefined;
          row.tenant = undefined;
        }
        row.botUserId = revoked || retry ? undefined : botUserId ?? row.botUserId;
        for (const [id, value] of Object.entries(entered)) {
          // A replaced secret gets a reference of its own, so that work in flight can tell it was replaced.
          await forgetCredential(secrets, row, id);
          const { secret } = fields.get(id)!;
          // What the platform has just refused is not kept.
          if (revoked && secret && connector.sendsWith.includes(id)) continue;
          row.credentials[id] = secret ? { ref: await secrets.write(value) } : { value };
        }
        if (revoked) {
          await sender.revoke(store, row, as);
          // Checked before the change commits, as the answer is built from it.
          view(row);
          return row;
        }
        if (input.state === "on" && row.reason === "revoked") {
          if (!sendable(connector, row)) throw new WorkspaceError("invalid_input", "Replace the refused credentials before turning the installation on.");
          row.reason = undefined;
          row.revokedAt = undefined;
        }
        if (input.state === "off") row.state = "off";
        else if (input.state === "on" || row.state !== "off") row.state = enabledState(row, connector);
        row.updatedAt = Math.max(now(), row.updatedAt + 1, (row.privateChannelSince ?? 0) + 1);
        if (!row.privateChannelMessages) row.privateChannelSince = undefined;
        else if (row.privateChannelSince === undefined || row.state !== priorState || switching || sending) row.privateChannelSince = row.updatedAt;
        await store.update(row);
        await changed(as, row, "updated");
        if (retry && sendable(connector, row)) await sender.retryIdentification(as, { id: row.id, sending: sendingMark(connector, row) }, retry);
        view(row);
        return row;
      }).then(row => shown(row));
    }),
    admin<{ id: string }>(ops.remove, (input, as) => repository.atomically(async store => {
      const row = await existing(store, as, input.id);
      await store.remove(as.workspace, row.id);
      for (const id of Object.keys(row.credentials)) await forgetCredential(secrets, row, id);
      await changed(as, row, "removed");
      return { removed: true };
    })),
  ];
}
