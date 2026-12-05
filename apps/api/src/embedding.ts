import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { appAudience, appOfAudience, createAppEmbedSession, EMBED_LIMITS, embedRoutes, isAppAudience, isEmbedOrigin, issueEmbedSession, type AppEmbedRequest, type AppEmbedSession, type EmbedContent, type EmbedGrant, type EmbedRequest, type EmbedSessionView, type EmbedWrite } from "@open-workspace/core/embedding";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CatalogError, contentRevision } from "@open-workspace/core/files";
import { type Collaboration, unitTypes } from "@open-workspace/office-server/collaboration";
import { statusOf } from "@open-workspace/protocol-http";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { EmbedRepository } from "@open-workspace/server-core/embedding";
import { fingerprintOf, type IdempotencyRepository } from "@open-workspace/server-core/idempotency";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { WHOLE_FILE } from "@open-workspace/server-core/module";

interface EmbedServices {
  sessions: EmbedRepository;
  receipts: IdempotencyRepository;
  documents?: Documents;
  collaboration?: Collaboration;
  editorInstalled: boolean;
  /** Whether apps sign in for people here (K1). Without them no app asks for a session, and its capability is not offered. */
  apps?: boolean;
  memberships?: Memberships;
  delegation(grant: string, user: { id: string; name: string }, since?: number): Promise<Principal | null>;
  modulesOff(workspace: string): Promise<ReadonlySet<string>>;
  enabledOrigins(workspace: string): Promise<string[]>;
}
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const invalid = () => new WorkspaceError("unauthenticated", "The embedded session is missing or has expired.");
const denied = () => new WorkspaceError("forbidden", "This embedded session does not permit that operation.");
const hidden = () => new WorkspaceError("not_found", "The requested resource is unavailable.");

export function serveEmbedding(app: FastifyInstance, services: EmbedServices): Capability[] {
  const { sessions, documents, collaboration } = services;
  async function available(workspace: string, target: EmbedRequest) {
    if (!documents) throw new WorkspaceError("not_enabled", "The file service is not installed.");
    // A native app's WebView has no origin to compare (K5): the app's grant, checked on every request, stands in for it.
    if (!isAppAudience(target.audience)) {
      if (!isEmbedOrigin(target.audience)) throw new WorkspaceError("invalid_input", "Supply an exact HTTPS portal origin or a local development origin.");
      if (!(await services.enabledOrigins(workspace)).includes(target.audience)) throw new WorkspaceError("forbidden", "This organization has not enabled the portal origin.");
    }
    const off = await services.modulesOff(workspace);
    if (off.has("files") || (target.entry === "editor" && (!services.editorInstalled || off.has("office") || (collaboration && off.has("exchange"))))) {
      throw new WorkspaceError("not_enabled", "The organization has turned off a service this entry uses.");
    }
    return documents;
  }
  const ready = () => documents ? { state: "ready" as const } : { state: "not_enabled" as const, reason: "The file service is not installed." };
  /** Checks what a session would open and keeps it under the hash of a fresh credential, which only the answer carries. */
  async function grant(input: EmbedRequest, context: ExecutionContext): Promise<EmbedGrant> {
    if (context.actor.kind !== "person" || (input.access === "edit" && !context.scopes.includes("write"))) throw denied();
    // Idempotency results are persisted and cannot carry plaintext session credentials.
    if (context.idempotencyKey) throw new WorkspaceError("invalid_input", "Issue a fresh frame credential without an idempotency key.");
    const store = await available(context.workspace, input);
    const caller = callerOf(context);
    for (const id of input.resourceIds) {
      const file = await store.find(caller, id);
      if (!file) throw hidden();
      if (input.entry === "editor" && !Object.hasOwn(unitTypes, file.kind)) throw new WorkspaceError("unsupported", "This resource has no embedded Office editor.");
      if (input.access === "edit" && !await store.allowed(caller, id, "edit")) throw denied();
    }
    const now = Date.now(), expiresAt = now + (input.lifetimeSeconds ?? EMBED_LIMITS.lifetimeSeconds) * 1000;
    const token = "owe_" + randomBytes(32).toString("base64url");
    await sessions.atomically(async store => {
      await store.expire(now);
      await store.issue(digest(token), { workspace: context.workspace, actor: context.actor, grantId: context.delegation?.grant, request: input, createdAt: now, expiresAt });
    });
    return { token, expiresAt, entry: input.entry, audience: input.audience };
  }
  const issue: Capability<EmbedRequest, EmbedGrant> = {
    definition: issueEmbedSession,
    availability: ready,
    run: (input, context) => {
      // A portal names an origin. An app's audience comes only from its own token, through the capability below.
      if (isAppAudience(input.audience)) throw new WorkspaceError("invalid_input", "Supply an exact HTTPS portal origin or a local development origin.");
      return grant(input, context);
    },
  };
  /*
   * A native app's WebView (K5, MOD-02): one file, for the person the app's token acts for, bound to that app's grant.
   * What the session may do is the person's role on the file, narrowed by the grant's scopes.
   */
  const openInApp: Capability<AppEmbedRequest, AppEmbedSession> = {
    definition: createAppEmbedSession,
    availability: ready,
    async run(input, context) {
      const via = context.delegation;
      if (context.actor.kind !== "person" || !via) {
        throw new WorkspaceError("forbidden", "Only an app signed in for a person creates this session. A portal page uses workspace.embed.issue.");
      }
      const audience = appAudience(via.client);
      let access = input.access;
      if (!access) {
        const store = await available(context.workspace, { audience, entry: "editor", access: "read", resourceIds: [input.fileId] });
        access = context.scopes.includes("write") && await store.allowed(callerOf(context), input.fileId, "edit") ? "edit" : "read";
      }
      const request: EmbedRequest = { audience, entry: "editor", access, resourceIds: [input.fileId] };
      if (input.lifetimeSeconds !== undefined) request.lifetimeSeconds = input.lifetimeSeconds;
      const granted = await grant(request, context);
      return { ...granted, entry: "editor", access, page: embedRoutes.app };
    },
  };

  async function authorize(request: FastifyRequest) {
    const token = /^Bearer (owe_[A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    const sessionId = token && digest(token);
    const record = sessionId && await sessions.find(sessionId, Date.now());
    if (!record) throw invalid();
    const target = record.request;
    if (target.audience !== request.headers["x-workspace-embed-audience"]) throw denied();
    // An app's session stands only on that app's grant: without one, or with another app's, it opens nothing.
    const client = appOfAudience(target.audience);
    if (client !== undefined && !record.grantId) throw denied();
    const store = await available(record.workspace, target);
    const context: ExecutionContext = { workspace: record.workspace, actor: record.actor, channel: "http", requestId: request.id, scopes: target.access === "edit" ? ["read", "write"] : ["read"] };
    if (record.grantId) {
      // A session issued at or before an administrator signed its person out ends with the sign-out, even once the app
      // is signed in again; one from before sessions kept their time is taken for that (BP18).
      const granted = await services.delegation(record.grantId, record.actor, record.createdAt ?? 0);
      if (!granted?.via || granted.workspace?.id !== record.workspace || granted.user.id !== record.actor.id || !granted.scopes.includes("read")) throw denied();
      if (client !== undefined && granted.via.client !== client) throw denied();
      context.scopes = context.scopes.filter(scope => granted.scopes.includes(scope));
      context.role = granted.workspace.role;
      context.delegation = granted.via;
    } else if (services.memberships) {
      const member = (await services.memberships.of(record.actor.id)).find(member => member.id === record.workspace);
      if (!member) throw denied();
      context.role = member.role;
    }
    return { target, caller: callerOf(context), context, store, sessionId, expiresAt: record.expiresAt };
  }

  // These endpoints authenticate only the embed credential. An ambient cookie or a general OAuth token cannot expand it.
  app.register(async scope => {
    scope.addHook("onRequest", async (_request, reply) => { reply.header("Cache-Control", "no-store"); });
    scope.setErrorHandler((err: Error, _request, reply) => {
      if (err instanceof WorkspaceError && err.code !== "internal") return reply.code(statusOf[err.code]).send(err.toBody());
      if (err instanceof CatalogError) return reply.code(409).send(new WorkspaceError("conflict", err.message).toBody());
      return reply.send(err);
    });
    scope.get(embedRoutes.session, { schema: { summary: "Resources of the current embedded session", tags: ["embedding"] } }, async (request): Promise<EmbedSessionView> => {
      const { target, caller, context, store } = await authorize(request);
      const resources = [];
      for (const id of target.resourceIds) {
        const file = await store.find(caller, id);
        if (file) resources.push({ id: file.id, name: file.name, kind: file.kind });
      }
      if (target.entry === "editor" && resources.length === 0) throw hidden();
      const editable = target.access === "edit" && context.scopes.includes("write") && await store.allowed(caller, target.resourceIds[0], "edit");
      return { entry: target.entry, access: editable ? "edit" : "read", workspace: context.workspace, resources };
    });
    scope.get(embedRoutes.content, { schema: { summary: "Read the embedded editor's current document revision", tags: ["embedding"] } }, async (request): Promise<EmbedContent> => {
      const { target, caller, store } = await authorize(request);
      if (target.entry !== "editor") throw denied();
      const [id] = target.resourceIds;
      if (!await store.find(caller, id)) throw hidden();
      const content = collaboration ? await collaboration.read(caller, id) : await store.read(caller, id);
      return { snapshot: content.snapshot ?? null, revision: content.revision, writeMode: collaboration ? "mutations" : "snapshot" };
    });
    scope.put<{ Body: EmbedWrite }>(embedRoutes.content, {
      bodyLimit: WHOLE_FILE,
      schema: { tags: ["embedding"], summary: "Apply edits to the resource granted to this frame", body: {
        type: "object", required: ["base", "changeId"], additionalProperties: false,
        properties: { changeId: { type: "string", minLength: 1, maxLength: 128 }, base: { type: "integer", minimum: 0 }, preview: { type: "string", maxLength: 2000 }, snapshot: { type: "object" },
          mutations: { type: "array", minItems: 1, maxItems: 2048, items: { type: "object", required: ["id", "params"], additionalProperties: false,
            properties: { id: { type: "string", minLength: 1 }, params: { type: "object", required: ["unitId"], properties: { unitId: { type: "string" } } } } } } },
        oneOf: [{ required: ["snapshot"] }, { required: ["mutations"] }],
      } },
    }, async request => {
      const { target, caller, context, store, sessionId, expiresAt } = await authorize(request);
      if (target.entry !== "editor" || target.access !== "edit" || !context.scopes.includes("write")) throw denied();
      const [id] = target.resourceIds;
      if (!await store.find(caller, id) || !await store.allowed(caller, id, "edit")) throw denied();
      const body = request.body;
      const capability = "workspace.embed.save";
      const key = "embed:" + fingerprintOf(capability, [sessionId, id, body.changeId]);
      const claim = { workspace: caller.workspace, actor: caller.user, key, capability, fingerprint: fingerprintOf(capability, body), createdAt: Date.now(), expiresAt };
      const receipt = () => services.receipts.claim(claim);
      const previous = await receipt();
      if (previous && (previous.capability !== capability || previous.fingerprint !== claim.fingerprint)) {
        throw new WorkspaceError("conflict", "That change ID already identifies a different batch of edits.");
      }
      if (previous?.state === "done") return previous.output;
      const confirm = (revision: number) => services.receipts.complete(caller.workspace, caller.user, key, { revision });
      if (collaboration) {
        if (!("mutations" in body) || body.mutations.some(m => m.params.unitId !== id)) throw new WorkspaceError("invalid_input", "Send edits for the open collaborative document.");
        // SDK deduplication returns the first revision if the SDK committed before the receipt could be completed.
        const revision = await collaboration.submit(caller, id, body.mutations, body.base, { submissionId: key });
        await confirm(revision);
        return { revision };
      }
      if (!("snapshot" in body)) throw new WorkspaceError("invalid_input", "This editor expects a snapshot and its base revision.");
      try {
        // The receipt joins the same database transaction as the Drive content and its revision.
        const saved = await store.save(caller, id, { snapshot: body.snapshot, preview: body.preview ?? "" }, body.base,
          entry => confirm(contentRevision(entry)));
        return { revision: contentRevision(saved) };
      } catch (error) {
        // A simultaneous retry may have observed the pending receipt just before the first save committed.
        if (error instanceof CatalogError) {
          const concurrent = await receipt();
          if (concurrent?.state === "done") return concurrent.output;
        }
        throw error;
      }
    });
  });
  return services.apps ? [issue as Capability, openInApp as Capability] : [issue as Capability];
}
