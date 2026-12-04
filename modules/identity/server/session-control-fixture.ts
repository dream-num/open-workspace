import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import type { AppsRepository } from "./apps-repository.ts";
import type { AccountsRepository, SessionHolder } from "./repository.ts";

/*
 * For the browser tests alone (WORKSPACE_TESTING=1): a sign-in cannot be made hours old by waiting, and no
 * organization allows less than an hour. The first route makes the caller's own session as old as asked. The second
 * takes an access token that still works, ends it, and mints an access and a refresh token of the same grant whose
 * sign-in is that old: it hands whoever holds an access token a refresh token too, which the server never does
 * otherwise. Neither makes a sign-in younger. A server that is not a test server does not have them.
 */

const HOUR = 60 * 60 * 1000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const hoursOf = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 10_000 ? value : undefined;

export function serveSessionControlFixture(app: FastifyInstance, options: {
  repository: AccountsRepository;
  apps?: AppsRepository;
  holderOf(request: IncomingMessage): Promise<(SessionHolder & { token: string }) | undefined>;
  sessionId(token: string): string;
}) {
  const { repository, apps } = options;
  const body = { type: "object", required: ["hours"], properties: { hours: { type: "number" }, token: { type: "string" } } } as const;

  app.post<{ Body: { hours: number } }>("/workspace-api/testing/session-age", {
    schema: { summary: "Make the caller's session older", description: "For browser tests: the caller's own session becomes one that began `hours` ago.", tags: ["testing"], body },
  }, async (request, reply) => {
    const hours = hoursOf(request.body.hours);
    const holder = await options.holderOf(request.raw);
    if (!holder || hours === undefined) return reply.code(holder ? 400 : 401).send();
    const id = options.sessionId(holder.token);
    const now = Date.now();
    const kept = (await repository.sessionsOf(holder.user.id, now)).find((entry) => entry.id === id);
    if (!kept) return reply.code(401).send();
    await repository.atomically(async (store) => {
      await store.removeSession(id);
      await store.putSession(id, holder.user.id, Math.min(kept.createdAt, now - hours * HOUR), kept.expiresAt, kept.userAgent);
      if (kept.workspace) await store.setSessionWorkspace(id, kept.workspace);
    });
    return reply.code(204).send();
  });

  app.post<{ Body: { hours: number; token?: string } }>("/workspace-api/testing/app-sign-in-age", {
    schema: {
      summary: "Make an app's sign-in older", tags: ["testing"], body,
      description: "For browser tests: ends the access token given and answers a new access and refresh token of the same grant whose person signed in `hours` ago.",
    },
  }, async (request, reply) => {
    const hours = hoursOf(request.body.hours);
    const held = apps && request.body.token ? await apps.token(hash(request.body.token)) : undefined;
    const now = Date.now();
    if (!apps || !held || hours === undefined || held.kind !== "access" || held.service || held.signIn || held.revokedAt || held.expiresAt <= now) return reply.code(400).send();
    const signedInAt = Math.min(held.signedInAt ?? now, now - hours * HOUR);
    const access = randomBytes(32).toString("base64url");
    const refresh = randomBytes(32).toString("base64url");
    await apps.revokeToken(hash(request.body.token!), now);
    await apps.putToken(hash(access), held.grant.id, "access", now, held.expiresAt, undefined, undefined, signedInAt);
    await apps.putToken(hash(refresh), held.grant.id, "refresh", now, now + 24 * HOUR, undefined, undefined, signedInAt);
    return reply.send({ access_token: access, refresh_token: refresh, client_id: held.client.id });
  });
}
