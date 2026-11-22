import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { mailRoutes } from "@open-workspace/mail-contracts";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import { addressKind } from "@open-workspace/server-core/subscriptions/webhooks";
import { typeFromName } from "./capabilities.ts";
import type { Bindings } from "./bindings.ts";
import type { MailService } from "./service.ts";

/*
 * What Web Mail reads and writes that is not JSON: an attachment's or an inline picture's bytes, a file going up to be
 * attached, a message as `.eml`, and a remote picture fetched by the workspace (MAIL-040, MAIL-060, MAIL-061). Each
 * route asks who is calling and runs the same checks as the capabilities, through the same service.
 */

const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412,
  unsupported: 501, not_enabled: 403, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_REMOTE = 10 * 1024 * 1024;
const tags = ["mail"];
type Params = { mailbox: string; blob?: string; message?: string };

/** A file name a download may carry: no path, no quote, no line break. */
const safeName = (name: string) => name.replace(/[\\/"\r\n]+/g, " ").trim().slice(0, 200) || "file";
const disposition = (kind: "inline" | "attachment", name: string) => `${kind}; filename="${safeName(name).replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(safeName(name))}`;

async function readAll(stream: Readable, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).byteLength;
    if (size > limit) throw new WorkspaceError("invalid_input", `A file to attach is up to ${limit / 1024 / 1024} MB.`);
    chunks.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export async function serveMailRoutes(context: ServerContext, service: MailService, bindings: Bindings, options: { privateNetworks(): Promise<boolean>; testing: boolean }) {
  const { app, allow } = context;
  await app.register(async (scope) => {
    scope.setErrorHandler((error, _request, reply) => (isWorkspaceError(error)
      ? reply.code(statusOf[error.code]).send({ code: error.code, message: error.message }) : reply.send(error)));
    scope.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
    const caller = (request: { principal: unknown }) => contextFor(request.principal as Parameters<typeof contextFor>[0], "page");

    scope.get<{ Params: Params; Querystring: { name?: string; type?: string; download?: string } }>(mailRoutes.blob(":mailbox", ":blob"), {
      preHandler: allow("read"),
      schema: { summary: "The bytes of an attachment or an inline picture", description: "Read under the message's authorization each time (MAIL-061).", tags },
    }, async (request, reply) => {
      const found = await service.blob(caller(request), request.params.mailbox, request.params.blob!);
      const name = request.query.name ?? "attachment";
      // The type the message gives the part, where the server answers only bytes.
      const file = { ...found, type: found.type === "application/octet-stream" && request.query.type ? request.query.type : found.type };
      // Only a picture is shown inline, and none is ever run: the page cannot be made to treat a file as its own.
      const picture = /^image\/(png|gif|jpeg|webp)$/.test(file.type) && request.query.download === undefined;
      return reply.header("Content-Type", picture ? file.type : file.type.startsWith("text/") ? "text/plain; charset=utf-8" : file.type || "application/octet-stream")
        .header("Content-Disposition", disposition(picture ? "inline" : "attachment", name)).header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox").header("Cache-Control", "private, no-store").send(Buffer.from(file.bytes));
    });

    scope.post<{ Params: Params; Querystring: { name?: string; type?: string }; Body: Readable }>(mailRoutes.upload(":mailbox"), {
      preHandler: allow("write"), bodyLimit: MAX_UPLOAD + 1024,
      schema: { summary: "A file to attach to a message", description: "The body is the file, as application/octet-stream; ?name= and ?type= name it. Answers the attachment to send. Up to 25 MB.", tags },
    }, async (request, reply) => {
      const bytes = await readAll(request.body, MAX_UPLOAD);
      const name = safeName(request.query.name ?? "attachment");
      const type = request.query.type || typeFromName(name);
      const blobId = await service.upload(caller(request), request.params.mailbox, bytes, type);
      return reply.code(201).send({ blobId, name, type, size: bytes.byteLength });
    });

    scope.get<{ Params: Params }>(mailRoutes.original(":mailbox", ":message"), {
      preHandler: allow("read"),
      schema: { summary: "A message as it was received, as .eml", description: "MAIL-040.", tags },
    }, async (request, reply) => {
      const file = await service.original(caller(request), request.params.mailbox, request.params.message!);
      return reply.header("Content-Type", "message/rfc822").header("Content-Disposition", disposition("attachment", file.name)).header("Cache-Control", "private, no-store").send(Buffer.from(file.bytes));
    });

    scope.get<{ Params: { provider: string }; Querystring: { code?: string; state?: string; error?: string } }>(mailRoutes.oauthCallback(":provider" as "gmail"), {
      preHandler: allow("write"),
      schema: { summary: "Where a person comes back from Google or Microsoft after consenting", description: "Binds the mailbox they signed in to, then opens it in Web Mail (MAIL-007).", tags },
    }, async (request, reply) => {
      const provider = request.params.provider;
      if (provider !== "gmail" && provider !== "microsoft") throw new WorkspaceError("not_found", "There is no such provider.");
      const origin = `${request.protocol}://${request.headers["x-forwarded-host"] ?? request.headers.host}`;
      try {
        const mailbox = await bindings.finish(caller(request), provider, { ...request.query, origin });
        return reply.redirect(`/#/mail/${encodeURIComponent(mailbox)}/inbox`);
      } catch (error) {
        return reply.redirect(`/#/mail/binding-failed/${encodeURIComponent((error as Error).message)}`);
      }
    });

    scope.get<{ Params: Params; Querystring: { url: string } }>(mailRoutes.remote(":mailbox", ":message"), {
      preHandler: allow("read"),
      schema: {
        summary: "A remote picture of a message, fetched by the workspace",
        description: "Only a picture the message holds, fetched from the workspace's address without the reader's, so that its sender learns neither (MAIL-060).",
        querystring: { type: "object", required: ["url"], properties: { url: { type: "string" } } }, tags,
      },
    }, async (request, reply) => {
      const addresses = await service.remoteAddresses(caller(request), request.params.mailbox, request.params.message!);
      const wanted = request.query.url;
      if (!addresses.includes(wanted)) throw new WorkspaceError("not_found", "The message holds no such picture.");
      const url = new URL(wanted);
      const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
      const found = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => { throw new WorkspaceError("not_found", `${host} does not resolve.`); });
      const privateNetworks = await options.privateNetworks();
      for (const entry of found) {
        const kind = addressKind(entry.address);
        if (kind === "public" || (kind === "private" && privateNetworks) || (kind === "loopback" && options.testing)) continue;
        throw new WorkspaceError("forbidden", `${host} is not on the internet; the workspace fetches remote pictures from the internet only.`);
      }
      // No cookie, no referrer and no reader's address go with it: the sender's server sees the workspace.
      const answer = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Open Workspace image proxy", Accept: "image/*" } })
        .catch((error: Error) => { throw new WorkspaceError("unavailable", `The picture could not be fetched: ${error.message}.`); });
      const type = answer.headers.get("content-type")?.split(";")[0].trim() ?? "";
      if (!answer.ok || !/^image\/(png|gif|jpeg|webp|bmp|x-icon)$/.test(type)) throw new WorkspaceError("unavailable", "The address did not answer with a picture.");
      const bytes = new Uint8Array(await answer.arrayBuffer());
      if (bytes.byteLength > MAX_REMOTE) throw new WorkspaceError("unavailable", "The picture is larger than 10 MB.");
      return reply.header("Content-Type", type).header("X-Content-Type-Options", "nosniff").header("Cache-Control", "private, max-age=3600").send(Buffer.from(bytes));
    });
  });
}
