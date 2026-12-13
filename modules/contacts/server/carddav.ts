import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Contact } from "@open-workspace/contacts-contracts";
import { contactsSettingKeys } from "@open-workspace/core/address-book";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { ServerContext } from "@open-workspace/server-core/module";
import { checkedDetails } from "./model.ts";
import { contactBook, type ContactsRepository } from "./repository.ts";
import { readVCards, writeVCard } from "./vcard.ts";

/*
 * Standards-compliant CardDAV endpoint (RFC 6352 / RFC 4918; BP50; CNT-012):
 *
 * - `/.well-known/carddav` -> 301 redirect to `/workspace-api/carddav/`
 * - `/workspace-api/carddav/` (root service discovery)
 * - `/workspace-api/carddav/principals/:userId/` (principal resource)
 * - `/workspace-api/carddav/addressbooks/:userId/` (addressbook-home-set)
 * - `/workspace-api/carddav/addressbooks/:userId/contacts/` (personal contacts collection)
 * - `/workspace-api/carddav/addressbooks/:userId/contacts/:contactId.vcf` (vCard resource)
 *
 * Security hardening:
 * - Safe URI decoding returning 400 on malformed percent-encoding (no unhandled URIError 500s).
 * - Strict UID validation rejecting empty, >256 chars, `.`, `..`, `/`, `\`, `"`, and control chars.
 * - Bounded REPORT multiget fan-out (<= 500 hrefs, O(1) batched DB read via Map).
 */

const CARDDAV_BASE = "/workspace-api/carddav";
const MAX_BODY_BYTES = 262_144;
const MAX_MULTIGET_HREFS = 500;
const FORBIDDEN_UID_CHARS = /[\\/"\u0000-\u001F\u007F]/;

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const etagOf = (contact: Pick<Contact, "id" | "version">) => `"${contact.id}-v${contact.version}"`;

function safeDecode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function isValidContactUid(id: string): boolean {
  if (!id || id.length > 256) return false;
  if (id === "." || id === "..") return false;
  if (FORBIDDEN_UID_CHARS.test(id)) return false;
  return true;
}

function parseResourceUid(rawResource: string): string | undefined {
  const decoded = safeDecode(rawResource);
  if (decoded === undefined) return undefined;
  // Reject path separators or control chars even before stripping .vcf
  if (FORBIDDEN_UID_CHARS.test(decoded)) return undefined;
  const uid = decoded.endsWith(".vcf") ? decoded.slice(0, -4) : decoded;
  return isValidContactUid(uid) ? uid : undefined;
}

function normalizeEtag(header: string | undefined): string[] {
  if (!header) return [];
  return header.split(",").map(part => part.trim().replace(/^W\//i, "")).filter(Boolean);
}

function xmlMultiStatus(responses: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">\n` +
    responses.join("\n") +
    `\n</D:multistatus>\n`;
}

function davResponse(href: string, propsXml: string, status = "HTTP/1.1 200 OK"): string {
  return `  <D:response>\n    <D:href>${escapeXml(href)}</D:href>\n    <D:propstat>\n      <D:prop>\n${propsXml}\n      </D:prop>\n      <D:status>${status}</D:status>\n    </D:propstat>\n  </D:response>`;
}

function extractHrefs(xml: string): string[] {
  const hrefs: string[] = [];
  const pattern = /<(?:\w+:)?href\b[^>]*>([^<]+)<\/(?:\w+:)?href>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const raw = match[1].trim();
    if (raw) hrefs.push(raw);
    if (hrefs.length > MAX_MULTIGET_HREFS) break;
  }
  return hrefs;
}

function extractTextMatches(xml: string): string[] {
  const needles: string[] = [];
  const pattern = /<(?:\w+:)?text-match\b[^>]*>([^<]+)<\/(?:\w+:)?text-match>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const raw = match[1].trim();
    if (raw) needles.push(raw.toLowerCase());
  }
  return needles;
}

async function readBoundedText(request: FastifyRequest): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.raw) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface CardDavCaller {
  workspace: string;
  userId: string;
  context: ExecutionContext;
}

export function registerCardDavRoutes(options: {
  host: ServerContext;
  repository: ContactsRepository;
  events: Events;
  configuration?: ConfigurationService;
  now?: () => number;
}) {
  const { host, repository, events, configuration, now = Date.now } = options;

  async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply,
    scope: "read" | "write",
    targetUserId?: string,
  ): Promise<CardDavCaller | undefined> {
    const principal = await host.identify(request.raw);
    if (!principal) {
      reply.code(401).header("WWW-Authenticate", 'Bearer realm="Open Workspace CardDAV"').send("Authentication required.");
      return undefined;
    }
    if (!principal.workspace) {
      reply.code(403).send("No active organization.");
      return undefined;
    }
    if (principal.kind !== "person" || principal.workspace.role === "guest") {
      reply.code(403).send("CardDAV is available to organization members only.");
      return undefined;
    }
    if (!principal.scopes.includes(scope)) {
      reply.code(403).send(`CardDAV requires the ${scope} scope.`);
      return undefined;
    }
    if (!await host.isOn(principal.workspace.id)) {
      reply.code(403).send("Contacts is disabled for this organization.");
      return undefined;
    }
    if (configuration) {
      const enabled = await configuration.value<boolean>(contactsSettingKeys.carddavEnabled, { organization: principal.workspace.id });
      if (enabled === false) {
        reply.code(403).send("CardDAV synchronization is disabled by your organization administrator.");
        return undefined;
      }
    }
    if (targetUserId && targetUserId !== "me" && targetUserId !== principal.user.id) {
      reply.code(403).send("You can only access your own CardDAV address book.");
      return undefined;
    }
    const context: ExecutionContext = {
      workspace: principal.workspace.id,
      actor: { kind: "person", id: principal.user.id, name: principal.user.name },
      scopes: principal.scopes,
      role: principal.workspace.role,
      requestId: randomUUID(),
      channel: "http",
    };
    return { workspace: principal.workspace.id, userId: principal.user.id, context };
  }

  const sendOptions = (_request: FastifyRequest, reply: FastifyReply) => {
    reply
      .code(200)
      .header("DAV", "1, 2, 3, addressbook")
      .header("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, REPORT")
      .send();
  };

  async function labelNameMap(workspace: string, userId: string): Promise<Map<string, string>> {
    const labels = await repository.listLabels(workspace, userId);
    return new Map(labels.map(l => [l.id, l.name]));
  }

  async function handlePropfind(request: FastifyRequest, reply: FastifyReply, path: string): Promise<FastifyReply> {
    if (path === "/.well-known/carddav") {
      reply.code(301).header("Location", `${CARDDAV_BASE}/`).send();
      return reply;
    }
    if (path === CARDDAV_BASE || path === `${CARDDAV_BASE}/`) {
      const caller = await authenticate(request, reply, "read");
      if (!caller) return reply;
      const principalHref = `${CARDDAV_BASE}/principals/${encodeURIComponent(caller.userId)}/`;
      const xml = xmlMultiStatus([
        davResponse(`${CARDDAV_BASE}/`, [
          "        <D:resourcetype><D:collection/></D:resourcetype>",
          `        <D:current-user-principal><D:href>${escapeXml(principalHref)}</D:href></D:current-user-principal>`,
        ].join("\n")),
      ]);
      reply.code(207).header("DAV", "1, 2, 3, addressbook").type("application/xml; charset=utf-8").send(xml);
      return reply;
    }

    const principalMatch = /^\/workspace-api\/carddav\/principals\/([^/]+)\/?$/.exec(path);
    if (principalMatch) {
      const userIdParam = safeDecode(principalMatch[1]);
      if (userIdParam === undefined) { reply.code(400).send("Malformed URI encoding."); return reply; }
      const caller = await authenticate(request, reply, "read", userIdParam);
      if (!caller) return reply;
      const encoded = encodeURIComponent(caller.userId);
      const principalHref = `${CARDDAV_BASE}/principals/${encoded}/`;
      const homeHref = `${CARDDAV_BASE}/addressbooks/${encoded}/`;
      const xml = xmlMultiStatus([
        davResponse(principalHref, [
          "        <D:resourcetype><D:principal/></D:resourcetype>",
          `        <D:current-user-principal><D:href>${escapeXml(principalHref)}</D:href></D:current-user-principal>`,
          `        <C:addressbook-home-set><D:href>${escapeXml(homeHref)}</D:href></C:addressbook-home-set>`,
        ].join("\n")),
      ]);
      reply.code(207).header("DAV", "1, 2, 3, addressbook").type("application/xml; charset=utf-8").send(xml);
      return reply;
    }

    const homeMatch = /^\/workspace-api\/carddav\/addressbooks\/([^/]+)\/?$/.exec(path);
    if (homeMatch) {
      const userIdParam = safeDecode(homeMatch[1]);
      if (userIdParam === undefined) { reply.code(400).send("Malformed URI encoding."); return reply; }
      const caller = await authenticate(request, reply, "read", userIdParam);
      if (!caller) return reply;
      const depth = String(request.headers.depth ?? "1").trim();
      const encoded = encodeURIComponent(caller.userId);
      const homeHref = `${CARDDAV_BASE}/addressbooks/${encoded}/`;
      const bookHref = `${CARDDAV_BASE}/addressbooks/${encoded}/contacts/`;
      const ctag = await repository.getSyncCtag(caller.workspace, caller.userId);
      const responses = [
        davResponse(homeHref, [
          "        <D:resourcetype><D:collection/></D:resourcetype>",
          "        <D:displayname>Address Books</D:displayname>",
        ].join("\n")),
      ];
      if (depth !== "0") {
        responses.push(davResponse(bookHref, [
          "        <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>",
          "        <D:displayname>Personal Contacts</D:displayname>",
          `        <CS:getctag>${escapeXml(ctag)}</CS:getctag>`,
          '        <C:supported-address-data><C:address-data-type content-type="text/vcard" version="4.0"/><C:address-data-type content-type="text/vcard" version="3.0"/></C:supported-address-data>',
          "        <D:supported-report-set><D:supported-report><D:report><C:addressbook-multiget/></D:report></D:supported-report><D:supported-report><D:report><C:addressbook-query/></D:report></D:supported-report></D:supported-report-set>",
        ].join("\n")));
      }
      reply.code(207).header("DAV", "1, 2, 3, addressbook").type("application/xml; charset=utf-8").send(xmlMultiStatus(responses));
      return reply;
    }

    const bookMatch = /^\/workspace-api\/carddav\/addressbooks\/([^/]+)\/contacts\/?$/.exec(path);
    if (bookMatch) {
      const userIdParam = safeDecode(bookMatch[1]);
      if (userIdParam === undefined) { reply.code(400).send("Malformed URI encoding."); return reply; }
      const caller = await authenticate(request, reply, "read", userIdParam);
      if (!caller) return reply;
      const depth = String(request.headers.depth ?? "1").trim();
      const encoded = encodeURIComponent(caller.userId);
      const bookHref = `${CARDDAV_BASE}/addressbooks/${encoded}/contacts/`;
      const ctag = await repository.getSyncCtag(caller.workspace, caller.userId);
      const responses = [
        davResponse(bookHref, [
          "        <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>",
          "        <D:displayname>Personal Contacts</D:displayname>",
          `        <CS:getctag>${escapeXml(ctag)}</CS:getctag>`,
          '        <C:supported-address-data><C:address-data-type content-type="text/vcard" version="4.0"/><C:address-data-type content-type="text/vcard" version="3.0"/></C:supported-address-data>',
        ].join("\n")),
      ];
      if (depth !== "0") {
        const contacts = await repository.list(caller.workspace, caller.userId);
        for (const contact of contacts) {
          const href = `${bookHref}${encodeURIComponent(contact.id)}.vcf`;
          responses.push(davResponse(href, [
            `        <D:getetag>${escapeXml(etagOf(contact))}</D:getetag>`,
            "        <D:getcontenttype>text/vcard; charset=utf-8</D:getcontenttype>",
          ].join("\n")));
        }
      }
      reply.code(207).header("DAV", "1, 2, 3, addressbook").type("application/xml; charset=utf-8").send(xmlMultiStatus(responses));
      return reply;
    }

    reply.code(404).send("CardDAV resource not found.");
    return reply;
  }

  async function handleReport(request: FastifyRequest, reply: FastifyReply, path: string): Promise<FastifyReply> {
    const bookMatch = /^\/workspace-api\/carddav\/addressbooks\/([^/]+)\/contacts\/?$/.exec(path);
    if (!bookMatch) {
      reply.code(404).send("CardDAV collection not found.");
      return reply;
    }
    const userIdParam = safeDecode(bookMatch[1]);
    if (userIdParam === undefined) { reply.code(400).send("Malformed URI encoding."); return reply; }
    const caller = await authenticate(request, reply, "read", userIdParam);
    if (!caller) return reply;
    const body = await readBoundedText(request);
    if (body === null) {
      reply.code(413).send("CardDAV REPORT body exceeds maximum allowed size.");
      return reply;
    }
    const encoded = encodeURIComponent(caller.userId);
    const bookHref = `${CARDDAV_BASE}/addressbooks/${encoded}/contacts/`;
    const isMultiget = /addressbook-multiget/i.test(body);
    const responses: string[] = [];

    if (isMultiget) {
      const hrefs = extractHrefs(body);
      if (hrefs.length > MAX_MULTIGET_HREFS) {
        reply.code(400).send(`CardDAV multiget accepts at most ${MAX_MULTIGET_HREFS} href entries.`);
        return reply;
      }
      const [allContacts, labels] = await Promise.all([
        repository.list(caller.workspace, caller.userId),
        labelNameMap(caller.workspace, caller.userId),
      ]);
      const byId = new Map(allContacts.map(c => [c.id, c]));
      for (const href of hrefs) {
        const match = /\/([^/]+)\.vcf$/i.exec(href);
        const id = match ? parseResourceUid(match[1]) : undefined;
        const contact = id ? byId.get(id) : undefined;
        if (!contact) {
          responses.push(davResponse(href, "", "HTTP/1.1 404 Not Found"));
          continue;
        }
        const vcard = writeVCard(contact, labels);
        responses.push(davResponse(`${bookHref}${encodeURIComponent(contact.id)}.vcf`, [
          `        <D:getetag>${escapeXml(etagOf(contact))}</D:getetag>`,
          `        <C:address-data>${escapeXml(vcard)}</C:address-data>`,
        ].join("\n")));
      }
    } else {
      const needles = extractTextMatches(body);
      const [contacts, labels] = await Promise.all([
        repository.list(caller.workspace, caller.userId),
        labelNameMap(caller.workspace, caller.userId),
      ]);
      for (const contact of contacts) {
        const vcard = writeVCard(contact, labels);
        if (needles.length > 0 && !needles.every(n => vcard.toLowerCase().includes(n))) continue;
        responses.push(davResponse(`${bookHref}${encodeURIComponent(contact.id)}.vcf`, [
          `        <D:getetag>${escapeXml(etagOf(contact))}</D:getetag>`,
          `        <C:address-data>${escapeXml(vcard)}</C:address-data>`,
        ].join("\n")));
      }
    }
    reply.code(207).header("DAV", "1, 2, 3, addressbook").type("application/xml; charset=utf-8").send(xmlMultiStatus(responses));
    return reply;
  }

  host.app.addHook("onRequest", async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method !== "PROPFIND" && method !== "REPORT") return;
    const rawUrl = request.url.split("?")[0];
    if (rawUrl !== "/.well-known/carddav" && rawUrl !== CARDDAV_BASE && !rawUrl.startsWith(`${CARDDAV_BASE}/`)) return;
    if (method === "PROPFIND") return handlePropfind(request, reply, rawUrl);
    return handleReport(request, reply, rawUrl);
  });

  void host.app.register(async (scope) => {
    for (const mime of ["application/xml", "text/xml", "text/vcard", "text/x-vcard"]) {
      scope.addContentTypeParser(mime, { parseAs: "string", bodyLimit: MAX_BODY_BYTES }, (_request, body, done) => {
        done(null, typeof body === "string" ? body : body.toString("utf8"));
      });
    }

    for (const method of ["GET", "OPTIONS"] as const) {
      scope.route({
        method,
        url: "/.well-known/carddav",
        schema: { hide: true },
        handler: async (_request, reply) => {
          reply.code(301).header("Location", `${CARDDAV_BASE}/`).send();
        },
      });
    }

    for (const url of [
      CARDDAV_BASE,
      `${CARDDAV_BASE}/`,
      `${CARDDAV_BASE}/principals/:userId`,
      `${CARDDAV_BASE}/principals/:userId/`,
      `${CARDDAV_BASE}/addressbooks/:userId`,
      `${CARDDAV_BASE}/addressbooks/:userId/`,
      `${CARDDAV_BASE}/addressbooks/:userId/contacts`,
      `${CARDDAV_BASE}/addressbooks/:userId/contacts/`,
    ]) {
      scope.route({ method: "OPTIONS", url, schema: { hide: true }, handler: sendOptions });
    }

    const itemUrl = `${CARDDAV_BASE}/addressbooks/:userId/contacts/:resource`;

    scope.route({ method: "OPTIONS", url: itemUrl, schema: { hide: true }, handler: sendOptions });

    scope.route<{ Params: { userId: string; resource: string } }>({
      method: "GET",
      url: itemUrl,
      schema: { hide: true },
      handler: async (request, reply) => {
        const caller = await authenticate(request, reply, "read", request.params.userId);
        if (!caller) return;
        const id = parseResourceUid(request.params.resource);
        if (!id) { reply.code(400).send("Invalid contact identifier."); return; }
        const contact = await repository.get(caller.workspace, caller.userId, id);
        if (!contact) { reply.code(404).send("Contact not found."); return; }
        const etag = etagOf(contact);
        const inm = normalizeEtag(request.headers["if-none-match"]);
        if (inm.includes("*") || inm.includes(etag)) {
          reply.code(304).header("ETag", etag).send();
          return;
        }
        const labels = await labelNameMap(caller.workspace, caller.userId);
        const vcard = writeVCard(contact, labels);
        reply.code(200).header("ETag", etag).type("text/vcard; charset=utf-8").send(vcard);
      },
    });

    scope.route<{ Params: { userId: string; resource: string } }>({
      method: "PUT",
      url: itemUrl,
      schema: { hide: true },
      handler: async (request, reply) => {
        const caller = await authenticate(request, reply, "write", request.params.userId);
        if (!caller) return;
        const id = parseResourceUid(request.params.resource);
        if (!id) { reply.code(400).send("Invalid contact identifier."); return; }
        const raw = typeof request.body === "string" ? request.body : "";
        if (!raw.trim()) { reply.code(400).send("Empty vCard body."); return; }
        let parsed;
        try {
          const cards = readVCards(raw);
          if (cards.length !== 1) { reply.code(400).send("PUT must contain exactly one vCard."); return; }
          parsed = { source: cards[0].source, details: checkedDetails(cards[0].details) };
        } catch (err) {
          reply.code(400).send(isWorkspaceError(err) ? err.message : "Invalid vCard payload.");
          return;
        }

        const ifMatch = normalizeEtag(request.headers["if-match"]);
        const ifNoneMatch = normalizeEtag(request.headers["if-none-match"]);

        const result = await repository.atomically(contactBook(caller.workspace, caller.userId), async (store) => {
          const before = await store.get(caller.workspace, caller.userId, id);
          if (ifNoneMatch.includes("*") && before) return { status: 412 as const };
          if (ifMatch.length > 0 && (!before || (!ifMatch.includes("*") && !ifMatch.includes(etagOf(before))))) {
            return { status: 412 as const };
          }
          const ts = now();
          if (!before) {
            const cutoff = ts - 30 * 24 * 60 * 60 * 1000;
            await store.expire(caller.workspace, caller.userId, cutoff);
            const trash = await store.archived(caller.workspace, caller.userId, cutoff);
            if (trash.some(row => row.contact.id === id)) return { status: 409 as const };
          }
          const saved: Contact = before
            ? {
                ...parsed.details,
                starred: parsed.details.starred ?? before.starred, photo: parsed.details.photo ?? before.photo,
                extraFields: parsed.details.extraFields ?? before.extraFields,
                id: before.id,
                version: before.version + 1,
                sources: before.sources.some(s => s.provider === "carddav")
                  ? before.sources
                  : [...before.sources, { provider: "carddav", id: parsed.source }],
              }
            : {
                ...parsed.details,
                id,
                version: 1,
                sources: [{ provider: "carddav", id: parsed.source }],
              };
          await store.save(caller.workspace, caller.userId, saved);
          await store.bumpSyncCtag(caller.workspace, caller.userId, `${ts}-${randomUUID().slice(0, 8)}`, ts);
          await events.publish(caller.context, before ? "contacts.contact.updated" : "contacts.contact.created", { id: saved.id, version: saved.version }, { subject: caller.userId });
          return { status: (before ? 204 : 201) as 201 | 204, etag: etagOf(saved) };
        });

        if (result.status === 412) {
          reply.code(412).send("Precondition failed: contact ETag mismatch.");
          return;
        }
        if (result.status === 409) { reply.code(409).send("Recover this contact from Trash before replacing it."); return; }
        reply.code(result.status).header("ETag", result.etag).send();
      },
    });

    scope.route<{ Params: { userId: string; resource: string } }>({
      method: "DELETE",
      url: itemUrl,
      schema: { hide: true },
      handler: async (request, reply) => {
        const caller = await authenticate(request, reply, "write", request.params.userId);
        if (!caller) return;
        const id = parseResourceUid(request.params.resource);
        if (!id) { reply.code(400).send("Invalid contact identifier."); return; }
        const ifMatch = normalizeEtag(request.headers["if-match"]);
        const result = await repository.atomically(contactBook(caller.workspace, caller.userId), async (store) => {
          const before = await store.get(caller.workspace, caller.userId, id);
          if (!before) return { status: 404 as const };
          if (ifMatch.length > 0 && !ifMatch.includes("*") && !ifMatch.includes(etagOf(before))) {
            return { status: 412 as const };
          }
          const ts = now();
          await store.archive(caller.workspace, caller.userId, { contact: before, deletedAt: ts, reason: "deleted" });
          await store.remove(caller.workspace, caller.userId, before.id);
          await store.bumpSyncCtag(caller.workspace, caller.userId, `${ts}-${randomUUID().slice(0, 8)}`, ts);
          await events.publish(caller.context, "contacts.contact.deleted", { id: before.id, version: before.version + 1 }, { subject: caller.userId });
          return { status: 204 as const };
        });
        if (result.status === 404) { reply.code(404).send("Contact not found."); return; }
        if (result.status === 412) { reply.code(412).send("Precondition failed: contact ETag mismatch."); return; }
        reply.code(204).send();
      },
    });
  });
}
