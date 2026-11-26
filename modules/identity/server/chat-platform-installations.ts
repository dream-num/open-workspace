import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { chatEventsPath, chatPlatformCapabilities as ops, chatPlatformEvents, type ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { chatPlatforms } from "@open-workspace/server-core/chat-platforms";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { Identity } from "@open-workspace/server-core/identity";
import { provisionPlatformInstallationGrant } from "./chat-platform-grants.ts";
import type { PlatformGrantRepository } from "./chat-platform-grants-repository.ts";
import type { AccountsRepository } from "./repository.ts";
import type { AppsRepository } from "./apps-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";
import { enabledState, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";

export interface ChatPlatformServices {
  repository: ChatPlatformRepository;
  grants?: PlatformGrantRepository;
  apps?: AppsRepository;
  catalog?: CapabilityRegistry;
  configuration?: ConfigurationService;
  accounts: AccountsRepository;
  identity: Identity;
  platforms: ReturnType<typeof chatPlatforms>;
  secrets: SecretStore;
  events: Events;
  now(): number;
}

function checkManualId(connector: ChatPlatformConnector, botUserId?: string) {
  if (botUserId !== undefined && connector.identify().kind !== "unsupported") {
    throw new WorkspaceError("invalid_input", "This platform identifies the bot from its token.");
  }
}

export function installationCapabilities(chat: ChatPlatformServices & { sender: ChatPlatformSender }, config: ServerContext["config"]): Capability[] {
  const { repository, platforms, secrets, events, now, sender } = chat;
  function view(row: StoredInstallation): ChatInstallation {
    const origin = config.url && new URL(config.url);
    const fixture = config.testing && row.platform === "test-chat" && origin && origin.protocol === "http:" && origin.hostname === "127.0.0.1";
    if (!origin || (origin.protocol !== "https:" && !fixture)) throw new WorkspaceError("not_configured", "Set WORKSPACE_URL to the public HTTPS address for platform events.");
    const requestUrl = new URL(chatEventsPath(row.platform, row.installation), origin).href;
    const entry = platforms.get(row.platform);
    if (!entry) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
    return { id: row.id, platform: row.platform, installation: row.installation, appName: row.appName,
      manifest: entry.connect().manifest({ appName: row.appName, requestUrl }), requestUrl, botUserId: row.botUserId,
      state: row.state, verifiedAt: row.verifiedAt, reason: row.reason, revokedAt: row.revokedAt,
      signingSecretSet: Boolean(row.signingRef), botTokenSet: Boolean(row.tokenRef),
      createdAt: row.createdAt, updatedAt: row.updatedAt, createdBy: row.createdBy };
  }
  function admin<Input>(definition: CapabilityDefinition, change: (input: Input, as: ExecutionContext) => unknown): Capability {
    return { definition, run(input, as) {
      if (!administers(as.role) && !as.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only an organization administrator can manage chat platforms.");
      return change(input as Input, as);
    } };
  }
  const changed = (as: ExecutionContext, row: StoredInstallation, change: string) => events.publish(as, chatPlatformEvents.changed.type,
    { id: row.id, platform: row.platform, installation: row.installation, change }, { subject: row.id });
  async function existing(store: ChatPlatformRepository, as: ExecutionContext, id: string) {
    const row = await store.installation(as.workspace, id);
    if (!row) throw new WorkspaceError("not_found", "There is no such chat installation in this organization.");
    return row;
  }
  return [
    admin(ops.platforms, () => platforms.list()),
    admin(ops.list, async (_input, as) => (await repository.installations(as.workspace)).map(view)),
    admin<{ platform: string; installation: string; botUserId?: string; appName?: string }>(ops.create, async (input, as) => {
      const entry = platforms.get(input.platform);
      if (!entry) throw new WorkspaceError("not_found", "This chat platform is not registered.");
      checkManualId(entry.connect(), input.botUserId);
      const at = now();
      const row: StoredInstallation = { id: randomUUID(), workspace: as.workspace, platform: input.platform, installation: input.installation,
        appName: input.appName ?? "Open Workspace", botUserId: input.botUserId, state: "pending", createdAt: at, updatedAt: at, createdBy: as.actor.id };
      const installation = view(row);
      return repository.atomically(async store => {
        if (!await store.create(row)) throw new WorkspaceError("conflict", "This platform installation is already registered.");
        await provisionPlatformInstallationGrant(chat, row);
        await changed(as, row, "created");
        return { installation, requestUrl: installation.requestUrl, manifest: installation.manifest };
      });
    }),
    admin<{ id: string; state?: "on" | "off"; signingSecret?: string; botToken?: string; botUserId?: string }>(ops.update, async (input, as) => {
      const before = await existing(repository, as, input.id);
      if (input.botUserId !== undefined) checkManualId(sender.connector(before), input.botUserId);
      let botUserId = input.botUserId;
      let revoked = false;
      let retry: RetryLater | WorkspaceError | undefined;
      // Identify the incoming token before opening the installation's database write transaction.
      if (input.botToken !== undefined) {
        try {
          const result = await sender.identify(before, input.botToken);
          if ("botUserId" in result) botUserId = result.botUserId;
          else if ("failed" in result) {
            if (result.failed !== "revoked") throw new WorkspaceError("invalid_input", "The platform could not identify a bot for this token.");
            revoked = true;
          }
        } catch (error) {
          if (!(error instanceof RetryLater || (error instanceof WorkspaceError && error.code === "rate_limited"))) throw error;
          retry = error;
        }
      }
      return repository.atomically(async store => {
        const row = await existing(store, as, input.id);
        if (input.botToken !== undefined && row.tokenRef !== before.tokenRef) {
          throw new WorkspaceError("conflict", "The bot token changed while the platform was identifying it. Try again.");
        }
        row.botUserId = revoked || retry ? undefined : botUserId ?? row.botUserId;
        if (input.signingSecret !== undefined) row.signingRef = await secrets.write(input.signingSecret, row.signingRef);
        if (input.botToken !== undefined) {
          if (row.tokenRef) await secrets.write("", row.tokenRef);
          row.tokenRef = revoked ? undefined : await secrets.write(input.botToken);
        }
        if (revoked) {
          await sender.revoke(store, row, as);
          return view(row);
        }
        if (input.state === "on" && row.reason === "revoked") {
          if (!row.tokenRef) throw new WorkspaceError("invalid_input", "Replace the revoked token before turning the installation on.");
          row.reason = undefined;
          row.revokedAt = undefined;
        }
        if (input.state === "off") row.state = "off";
        else if (input.state === "on" || row.state !== "off") row.state = enabledState(row);
        row.updatedAt = Math.max(now(), row.updatedAt + 1);
        await store.update(row);
        await changed(as, row, "updated");
        if (retry && row.tokenRef) await sender.retryIdentification(as, {
          id: row.id, tokenRef: row.tokenRef,
        }, retry);
        return view(row);
      });
    }),
    admin<{ id: string }>(ops.remove, (input, as) => repository.atomically(async store => {
      const row = await existing(store, as, input.id);
      await store.remove(as.workspace, row.id);
      if (row.signingRef) await secrets.write("", row.signingRef);
      if (row.tokenRef) await secrets.write("", row.tokenRef);
      await changed(as, row, "removed");
      return { removed: true };
    })),
  ];
}
