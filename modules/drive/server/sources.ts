import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DriveProvider, SourceAccount, SourceEntry } from "@open-workspace/drive-contracts/sources";
import { contextFor, type Capability } from "@open-workspace/server-core/capabilities";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { token, type ServerModule } from "@open-workspace/server-core/module";
import { textOf } from "./blobs.ts";
import { FILES_REPOSITORY, type StoredConnection } from "./repository.ts";

/*
 * Outside sources of files (W11; NC-01, NC-04, CON-01 to CON-04): a person connects their own account at a source,
 * Nextcloud first, with an app password the server keeps sealed, and then browses it and reads its files through the
 * workspace, read-only. What they may do with each item is what the source says, translated by its connector, and
 * narrowed by what the connector supports and the workspace allows; never more. Who they are is the workspace's
 * session, and the account is the one they bound: no request names a user of the source, a path never leaves their
 * files, and only the Nextcloud servers the deployment names are reached.
 */

/** The kinds of outside sources the deployment connects, each answered by a connector. The server entry binds them. */
export const DRIVE_PROVIDERS = token<DriveProvider[]>("drive.providers", "the outside sources of files the deployment connects");

const settings: ConfigDefinition[] = [{
  key: "sources.nextcloudAddresses", version: 1, type: "list", label: "Nextcloud servers",
  description: "The Nextcloud servers people may connect their own accounts on, by address, such as https://cloud.example.com. No other address is reached; without any, nobody connects a Nextcloud.",
  default: [], scopes: [], effect: "live",
}];

const connectionEvent = (type: string, description: string, properties: Record<string, unknown>) =>
  ({ type, version: 1, description, resource: "sources.connection", data: { type: "object" as const, required: Object.keys(properties), properties } });
const events = [
  connectionEvent("sources.connection.added", "A person connected their account at an outside source of files.", { id: { type: "string" }, kind: { type: "string" }, address: { type: "string" } }),
  connectionEvent("sources.connection.removed", "A person removed their connection to an outside source of files.", { id: { type: "string" } }),
];

/** What a text file a program reads may be, and how large. */
const READABLE = /^text\/|^application\/(json|xml|yaml|x-yaml|javascript)/;
const READABLE_SIZE = 1024 * 1024;

const supportsSchema = {
  type: "object", description: "What the source can do at all; what it cannot is not offered.",
  properties: Object.fromEntries(["read", "write", "conditionalWrite", "locks", "versions", "shares", "events", "atomicMove"].map((name) => [name, { type: "boolean" }])),
};
const connectionSchema = {
  type: "object", required: ["id", "kind", "address", "account", "supports"],
  properties: { id: { type: "string" }, kind: { type: "string" }, address: { type: "string" }, account: { type: "string", description: "The account as the source names it." }, name: { type: "string" }, supports: supportsSchema },
};
const actionsSchema = {
  type: "object", description: "What the caller may do with it, as the source allows and the workspace narrows: reading is not downloading, sharing is not managing access.",
  properties: Object.fromEntries(["read", "download", "edit", "share", "manageAccess", "delete", "rename", "createChild"].map((name) => [name, { type: "boolean" }])),
};
const entrySchema = {
  type: "object", required: ["path", "name", "folder", "shared", "allowed"],
  properties: {
    path: { type: "string" }, name: { type: "string" }, folder: { type: "boolean" }, mediaType: { type: "string" }, size: { type: "number" },
    modifiedAt: { type: "number" }, version: { type: "string" }, sourceId: { type: "string" }, shared: { type: "boolean" }, owner: { type: "string" }, allowed: actionsSchema,
  },
};
const connectionId = { type: "string", description: "The connection's id, as drive.source.list gives it." };
const path = { type: "string", description: "A path inside the account's files, such as /Documents/plan.md. Left out, the top." };

export const sources: ServerModule = {
  manifest: {
    id: "sources", version: "0.1.0", platform: 1, requires: [FILES_REPOSITORY, SECRETS, CONFIGURATION], optional: [DRIVE_PROVIDERS, EVENTS],
    configuration: settings, events,
  },
  start({ app, allow }, services) {
    const repository = services.get(FILES_REPOSITORY);
    const secrets = services.get(SECRETS);
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    const providers = new Map((services.find(DRIVE_PROVIDERS) ?? []).map((provider) => [provider.kind, provider]));
    const providerOf = (kind: string) => {
      const provider = providers.get(kind);
      if (!provider) throw new WorkspaceError("not_configured", `This workspace does not connect ${kind}.`);
      return provider;
    };
    const addresses = async () => (await configuration.value<string[]>("sources.nextcloudAddresses") ?? []).map((address) => address.replace(/\/+$/, ""));
    const view = (connection: StoredConnection) => ({
      id: connection.id, kind: connection.kind, address: connection.address, account: connection.account,
      ...(connection.name ? { name: connection.name } : {}), supports: providerOf(connection.kind).supports,
    });

    /** The caller's own connection and the account it reaches; never anyone else's, whatever the request says. */
    async function connected(caller: Caller, id: string): Promise<{ connection: StoredConnection; account: SourceAccount; provider: DriveProvider }> {
      const connection = (await repository.connections(caller.workspace, caller.user)).find((entry) => entry.id === id);
      if (!connection) throw new WorkspaceError("not_found", "You have no such connection.");
      const provider = providerOf(connection.kind);
      // A server the deployment no longer names is not reached, even by a connection made before.
      if (!(await addresses()).includes(connection.address)) throw new WorkspaceError("not_configured", `${connection.address} is no longer a server this workspace connects.`);
      const secret = await secrets.read(connection.secret);
      if (!secret) throw new WorkspaceError("not_configured", "The connection's app password is gone. Connect the source again.");
      return { connection, account: { address: connection.address, user: connection.account, secret }, provider };
    }
    /** What the caller may do with an item: the source's answer, narrowed by what the connector does. */
    const narrowed = (provider: DriveProvider, entry: SourceEntry): SourceEntry => ({
      ...entry,
      allowed: {
        ...entry.allowed,
        download: entry.allowed.download && provider.supports.read,
        edit: entry.allowed.edit && provider.supports.write,
        delete: entry.allowed.delete && provider.supports.write,
        rename: entry.allowed.rename && provider.supports.write,
        createChild: entry.allowed.createChild && provider.supports.write,
        share: entry.allowed.share && provider.supports.shares,
        manageAccess: false,
      },
    });
    const announce = async (caller: Caller, type: string, data: Record<string, unknown>, subject: string) => {
      if (events && caller.context) await events.publish(caller.context, type, data, { subject });
    };

    const base = { version: 1, module: "drive", execution: "inline", openWorld: true } as const;
    const everywhere = ["http", "mcp", "cli", "automation"] as const;
    const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: everywhere, requires: { scopes: ["read"] } } as const;
    const availability = async () => providers.size && (await addresses()).length ? { state: "ready" as const }
      : { state: "not_configured" as const, reason: "The deployment names no Nextcloud server people may connect (WORKSPACE_SOURCES_NEXTCLOUD_ADDRESSES)." };
    const capability = <Input,>(definition: CapabilityDefinition, run: Capability<Input>["run"], always = false): Capability =>
      ({ definition, run, ...(always ? {} : { availability }) } as Capability);

    const capabilities: Capability[] = [
      capability<{ kind: string; address: string; login: string; appPassword: string }>({
        ...base, id: "drive.source.connect", kind: "command", effect: "write", idempotent: false, channels: ["http"], requires: { scopes: ["write"] },
        leftOut: {
          mcp: "It takes the password of the person's own account at the source, which an assistant is not handed.",
          cli: "It takes the password of the person's own account at the source, which a terminal would keep in its history.",
          automation: "A flow does not connect accounts: each person connects their own.",
        },
        description: "Connects the caller's own account at an outside source of files, Nextcloud, with an app password made for the workspace there. The source says whose account the login is; the password is kept sealed and never shown again. Only servers the deployment names are reached.",
        input: {
          type: "object", required: ["kind", "address", "login", "appPassword"], additionalProperties: false,
          properties: {
            kind: { enum: ["nextcloud"] }, address: { type: "string", description: "The server, such as https://cloud.example.com." },
            login: { type: "string", minLength: 1 }, appPassword: { type: "string", minLength: 1, description: "An app password made in the source's security settings." },
          },
        },
        output: connectionSchema,
      }, async ({ kind, address, login, appPassword }, context) => {
        const caller = callerOf(context);
        const provider = providerOf(kind);
        const given = address.trim().replace(/\/+$/, "");
        if (!(await addresses()).includes(given)) throw new WorkspaceError("forbidden", `${given} is not a server this workspace connects.`);
        // Whose account it is, the source says: not the login typed, and nothing the request adds.
        const who = await provider.verify(given, login, appPassword);
        const id = randomUUID();
        const connection: StoredConnection = { id, user: caller.user, kind, address: given, account: who.user, ...(who.name ? { name: who.name } : {}), secret: await secrets.write(appPassword), createdAt: Date.now() };
        await repository.atomically(async (store) => {
          await store.putConnection(caller.workspace, connection);
          await announce(caller, "sources.connection.added", { id, kind, address: given }, id);
        });
        return view(connection);
      }),
      capability({
        ...query, id: "drive.source.list",
        description: "Lists the caller's own connections to outside sources of files, with what each source can do.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: { type: "array", items: connectionSchema },
      }, async (_input, context) => (await repository.connections(context.workspace, context.actor.id)).filter((entry) => providers.has(entry.kind)).map(view), true),
      capability<{ id: string }>({
        ...base, id: "drive.source.disconnect", kind: "command", effect: "write", idempotent: true, channels: everywhere, requires: { scopes: ["write"] },
        description: "Removes one of the caller's own connections to an outside source, and forgets its app password. Nothing at the source changes.",
        input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: connectionId } },
        output: { type: "object", required: ["removed"], properties: { removed: { type: "boolean" } } },
      }, async ({ id }, context) => {
        const caller = callerOf(context);
        const connection = (await repository.connections(caller.workspace, caller.user)).find((entry) => entry.id === id);
        if (!connection) return { removed: false };
        await repository.atomically(async (store) => {
          await store.removeConnection(caller.workspace, caller.user, id);
          await announce(caller, "sources.connection.removed", { id }, id);
        });
        await secrets.write("", connection.secret);
        return { removed: true };
      }, true),
      capability<{ connection: string; path?: string }>({
        ...query, id: "drive.source.browse",
        description: "Lists a folder of an outside source the caller connected, or describes one file: each item with its path, size, version and what the caller may do with it, as the source allows. Read-only: the workspace changes nothing at the source.",
        input: { type: "object", required: ["connection"], additionalProperties: false, properties: { connection: connectionId, path } },
        output: { type: "array", items: entrySchema },
      }, async ({ connection: id, path: at }, context) => {
        const { account, provider } = await connected(callerOf(context), id);
        return (await provider.list(account, at ?? "/")).map((entry) => narrowed(provider, entry));
      }),
      capability<{ connection: string; path: string }>({
        ...query, id: "drive.source.read",
        description: "Reads a text file of an outside source the caller connected, when the source lets its bytes be taken out; for other files it says what the file is. A file the source only lets be read in place is refused.",
        input: { type: "object", required: ["connection", "path"], additionalProperties: false, properties: { connection: connectionId, path: { ...path, description: "The file's path inside the account's files." } } },
        output: { type: "string" },
      }, async ({ connection: id, path: at }, context) => {
        const { account, provider } = await connected(callerOf(context), id);
        const entry = await provider.entry(account, at);
        if (!entry) throw new WorkspaceError("not_found", "There is no such item in the source, or it is no longer shared with you.");
        if (entry.folder) throw new WorkspaceError("invalid_input", "A folder is browsed, not read.");
        if (!narrowed(provider, entry).allowed.download) throw new WorkspaceError("forbidden", "The source does not let this file's bytes be taken out.");
        if (!READABLE.test(entry.mediaType ?? "") || (entry.size ?? Infinity) > READABLE_SIZE) return `${entry.name} is a ${entry.mediaType || "binary"} file of ${entry.size ?? "unknown"} bytes. Its content is not text.`;
        return textOf((await provider.open(account, at)).bytes);
      }),
    ];

    // A file's bytes for the page's viewer and downloads, as the source lets them out, and never kept by the workspace.
    app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/workspace-api/sources/:id/content", {
      preHandler: allow("read"),
      schema: {
        summary: "A file of an outside source", description: "The bytes of a file of the caller's own connection, when the source lets them be taken out. A request names no user of the source: it is the connection's.",
        tags: ["sources"], params: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        querystring: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    }, async (request, reply) => {
      const caller: Caller = { workspace: request.principal!.workspace!.id, user: request.principal!.user.id, context: contextFor(request.principal!, "page", request.id) };
      try {
        const { account, provider } = await connected(caller, request.params.id);
        const opened = await provider.open(account, request.query.path ?? "/");
        if (!narrowed(provider, opened.entry).allowed.download) throw new WorkspaceError("forbidden", "The source does not let this file's bytes be taken out.");
        return reply.header("Cache-Control", "no-store").type(opened.entry.mediaType ?? "application/octet-stream").send(opened.bytes);
      } catch (error) {
        if (error instanceof WorkspaceError) {
          const status = { not_found: 404, forbidden: 403, invalid_input: 400, not_configured: 503, unavailable: 503 }[error.code as string] ?? 409;
          return reply.code(status).send({ code: error.code, message: error.message });
        }
        throw error;
      }
    });

    return { capabilities };
  },
};
