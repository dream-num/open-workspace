import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { chatEventsPath, chatPlatformCapabilities as ops, chatPlatformEvents, type ChatInstallation, type InstallationState } from "@open-workspace/core/chat-platform-installations";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { chatPlatforms } from "@open-workspace/server-core/chat-platforms";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { ChatPlatformRepository, StoredInstallation } from "./chat-platform-repository.ts";

export interface ChatPlatformServices {
  repository: ChatPlatformRepository;
  platforms: ReturnType<typeof chatPlatforms>;
  secrets: SecretStore;
  events: Events;
  now(): number;
}

function view(row: StoredInstallation): ChatInstallation {
  return { id: row.id, platform: row.platform, installation: row.installation, ...(row.botUserId && { botUserId: row.botUserId }), state: row.state,
    signingSecretSet: Boolean(row.signingRef), botTokenSet: Boolean(row.tokenRef), createdAt: row.createdAt, updatedAt: row.updatedAt, createdBy: row.createdBy };
}

export function installationCapabilities({ repository, platforms, secrets, events, now }: ChatPlatformServices, origin?: string): Capability[] {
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
      if (!origin || new URL(origin).protocol !== "https:") throw new WorkspaceError("not_configured", "Set WORKSPACE_URL to the public HTTPS address for platform events.");
      const requestUrl = new URL(chatEventsPath(input.platform, input.installation), origin).href;
      const manifest = entry.connect().manifest({ appName: input.appName ?? "Open Workspace", requestUrl });
      const at = now();
      const row: StoredInstallation = { id: randomUUID(), workspace: as.workspace, platform: input.platform, installation: input.installation,
        botUserId: input.botUserId, state: "pending", createdAt: at, updatedAt: at, createdBy: as.actor.id };
      return repository.atomically(async store => {
        if (!await store.create(row)) throw new WorkspaceError("conflict", "This platform installation is already registered.");
        await changed(as, row, "created");
        return { installation: view(row), requestUrl, manifest };
      });
    }),
    admin<{ id: string; state?: InstallationState; signingSecret?: string; botToken?: string; botUserId?: string }>(ops.update, (input, as) =>
      repository.atomically(async store => {
        const row = await existing(store, as, input.id);
        row.state = input.state ?? row.state;
        row.botUserId = input.botUserId ?? row.botUserId;
        if (row.state === "active" && (!row.botUserId || !(input.signingSecret ?? row.signingRef) || !(input.botToken ?? row.tokenRef))) {
          throw new WorkspaceError("invalid_input", "Set the bot user id, signing secret and bot token before activation.");
        }
        if (input.signingSecret !== undefined) row.signingRef = await secrets.write(input.signingSecret, row.signingRef);
        if (input.botToken !== undefined) row.tokenRef = await secrets.write(input.botToken, row.tokenRef);
        row.updatedAt = now();
        await store.update(row);
        await changed(as, row, "updated");
        return view(row);
      })),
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
