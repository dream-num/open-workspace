import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  dynamicSelfHostedOutbound, nativeClient, nativeOutbound, nativeProvider,
} from "@open-workspace/mail-server";
import { memoryMail } from "@open-workspace/mail-server/memory";
import { mailSettingsOf } from "@open-workspace/mail-server/settings";

/*
 * Native Rust mail service HTTP/UDS adapter tests (`modules/mail/server/providers/native.ts`, decision 0105).
 * Verifies `/internal/v1/*` wire mapping, UDS `unix://` and HTTP transport, bearer secret + workspace headers,
 * SSE `watchInbox`, `nativeOutbound`, `dynamicSelfHostedOutbound`, and structured error mapping.
 */

const SECRET = "native-adapter-test-secret";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function createMockNativeServer(context: TestContext, opts: { listen: { port?: number; host?: string; path?: string } }) {
  const requests: RecordedRequest[] = [];
  const mailboxes = new Map<string, { id: string; address: string; name: string; kind: string; status: string; quotaMb: number }>([
    ["alice@openworkspace.test", { id: "mb-alice", address: "alice@openworkspace.test", name: "Alice", kind: "personal", status: "active", quotaMb: 5120 }],
    ["bob@openworkspace.test", { id: "mb-bob", address: "bob@openworkspace.test", name: "Bob", kind: "personal", status: "active", quotaMb: 5120 }],
  ]);
  const domains = new Set<string>(["openworkspace.test"]);
  const aliases = new Map<string, string>();
  const labels = new Map<string, { id: string; name: string; color?: string }>([
    ["lbl-1", { id: "lbl-1", name: "Important" }],
  ]);
  let signatureState = { state: "sig-1", text: "" };
  let vacationState = { version: 1, enabled: false, subject: "", textBody: "" };
  let sseClients: ServerResponse[] = [];
  let healthOk = true;
  let forceConflict = false;

  const readBody = (req: IncomingMessage) => new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

  const server = createHttpServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const parsed = new URL(rawUrl, "http://localhost");
    const method = req.method ?? "GET";
    const bodyText = await readBody(req);
    requests.push({ method, url: rawUrl, headers: req.headers, body: bodyText });

    if (req.headers.authorization !== `Bearer ${SECRET}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "unauthorized", message: "Invalid internal secret", retryable: false }));
      return;
    }

    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const path = parsed.pathname;

    if (forceConflict) {
      forceConflict = false;
      return json(409, { code: "conflict", message: "Simulated conflict", retryable: false });
    }

    if (method === "GET" && path === "/internal/v1/healthz") {
      return json(healthOk ? 200 : 503, { ok: healthOk });
    }
    if (method === "GET" && path === "/internal/v1/domains") {
      return json(200, {
        domains: [...domains].map((name) => ({ domain: name, name, dkimSelector: "ow1", verified: true })),
      });
    }
    if (method === "POST" && path === "/internal/v1/domains") {
      const data = JSON.parse(bodyText) as { domain: string };
      domains.add(data.domain.toLowerCase());
      return json(200, { domain: data.domain.toLowerCase(), created: true });
    }
    const dkimMatch = /^\/internal\/v1\/domains\/([^/]+)\/dkim$/.exec(path);
    if (method === "GET" && dkimMatch) {
      return json(200, { records: [{ selector: "ow1", value: "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0" }] });
    }
    if (method === "GET" && path === "/internal/v1/mailboxes") {
      const addr = parsed.searchParams.get("address")?.toLowerCase();
      const kind = parsed.searchParams.get("kind")?.toLowerCase();
      const list = [...mailboxes.values()].filter((m) =>
        (!addr || m.address === addr || aliases.get(addr) === m.address)
        && (!kind || m.kind === kind),
      );
      return json(200, { mailboxes: list });
    }
    if (method === "POST" && path === "/internal/v1/mailboxes") {
      const data = JSON.parse(bodyText) as { address: string; name?: string; kind?: string };
      const addr = data.address.toLowerCase();
      const created = { id: `mb-${addr}`, address: addr, name: data.name ?? addr, kind: data.kind ?? "personal", status: "active", quotaMb: 5120 };
      mailboxes.set(addr, created);
      return json(200, created);
    }
    const deleteMailboxMatch = /^\/internal\/v1\/mailboxes\/([^/]+)$/.exec(path);
    if (method === "DELETE" && deleteMailboxMatch) {
      const id = decodeURIComponent(deleteMailboxMatch[1]!);
      for (const [k, v] of mailboxes) {
        if (v.id === id) mailboxes.delete(k);
      }
      return json(200, { deleted: true });
    }
    const aliasMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/aliases$/.exec(path);
    if ((method === "PUT" || method === "POST") && aliasMatch) {
      const id = decodeURIComponent(aliasMatch[1]!);
      const target = [...mailboxes.values()].find((m) => m.id === id);
      const data = JSON.parse(bodyText) as { alias: string; present?: boolean };
      if (target) {
        if (data.present === false) aliases.delete(data.alias.toLowerCase());
        else aliases.set(data.alias.toLowerCase(), target.address);
      }
      return json(200, { alias: data.alias.toLowerCase() });
    }
    const retainedMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/retained-access$/.exec(path);
    if (method === "GET" && retainedMatch) {
      return json(200, {
        mailboxId: decodeURIComponent(retainedMatch[1]!),
        status: "retained",
        readable: true,
      });
    }
    if (method === "POST" && path === "/internal/v1/blobs") {
      return json(200, { blobId: "blob-uploaded-1", size: 5, contentType: "text/plain" });
    }
    if (method === "POST" && path === "/internal/v1/inbound/receive") {
      return json(200, { status: "delivered", messageId: "msg-inbound-1" });
    }
    const importMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/import$/.exec(path);
    if (method === "POST" && importMatch) {
      return json(200, { messageId: "msg-imported-1", folderId: "folder-inbox" });
    }
    const welcomeMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/welcome$/.exec(path);
    if (method === "POST" && welcomeMatch) {
      return json(200, { delivered: true });
    }
    if (method === "POST" && path === "/internal/v1/outbound/send") {
      return json(200, { submission: "sub-own-1", envId: "env-own-1", queued: true });
    }
    const sigMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/signature$/.exec(path);
    if (sigMatch) {
      if (method === "GET") return json(200, signatureState);
      if (method === "PUT") {
        const data = JSON.parse(bodyText) as { text: string };
        signatureState = { state: "sig-2", text: data.text };
        return json(200, signatureState);
      }
    }
    const vacMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/vacation$/.exec(path);
    if (vacMatch) {
      if (method === "GET") return json(200, vacationState);
      if (method === "PUT") {
        const data = JSON.parse(bodyText) as { enabled: boolean; subject?: string; textBody?: string };
        vacationState = { version: vacationState.version + 1, enabled: data.enabled, subject: data.subject ?? "", textBody: data.textBody ?? "" };
        return json(200, vacationState);
      }
    }
    const eventsMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/events$/.exec(path);
    if (method === "GET" && eventsMatch) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": connected\n\n");
      sseClients.push(res);
      req.on("close", () => {
        sseClients = sseClients.filter((c) => c !== res);
      });
      return;
    }
    const searchMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/search$/.exec(path);
    if (method === "GET" && searchMatch) {
      return json(200, {
        messages: [{
          id: "msg-1",
          threadId: "thr-1",
          subject: "Hello from Native",
          from: { email: "bob@openworkspace.test", name: "Bob" },
          to: [{ email: "alice@openworkspace.test" }],
          receivedAt: 1700000000000,
          snippet: "Body snippet",
          unread: true,
          starred: false,
          hasAttachments: false,
          labels: [],
          folder: "inbox",
        }],
        total: 1,
        position: 0,
      });
    }
    const msgMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/messages\/([^/]+)$/.exec(path);
    if (method === "GET" && msgMatch) {
      return json(200, {
        id: decodeURIComponent(msgMatch[2]!),
        threadId: "thr-1",
        messageId: "<mid-1@openworkspace.test>",
        subject: "Hello from Native",
        from: [{ email: "bob@openworkspace.test", name: "Bob" }],
        to: [{ email: "alice@openworkspace.test" }],
        cc: [],
        bcc: [],
        replyTo: [],
        receivedAt: 1700000000000,
        sentAt: 1700000000000,
        preview: "Hello text",
        bodyText: "Hello text",
        bodyHtml: "<p>Hello text</p>",
        isSeen: false,
        isFlagged: false,
        isDraft: false,
        hasAttachment: false,
        folderIds: ["f-inbox"],
        labels: [],
        attachments: [],
      });
    }
    const threadMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/threads\/([^/]+)$/.exec(path);
    if (method === "GET" && threadMatch) {
      return json(200, {
        threadId: decodeURIComponent(threadMatch[2]!),
        subject: "Hello from Native",
        messages: [{
          id: "msg-1",
          threadId: decodeURIComponent(threadMatch[2]!),
          messageId: "<mid-1@openworkspace.test>",
          subject: "Hello from Native",
          from: [{ email: "bob@openworkspace.test", name: "Bob" }],
          to: [{ email: "alice@openworkspace.test" }],
          cc: [],
          bcc: [],
          replyTo: [],
          receivedAt: 1700000000000,
          sentAt: 1700000000000,
          preview: "Hello text",
          bodyText: "Hello text",
          isSeen: false,
          isFlagged: false,
          isDraft: false,
          hasAttachment: false,
          folderIds: ["f-inbox"],
          labels: [],
          attachments: [],
        }],
      });
    }
    const foldersMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/folders$/.exec(path);
    if (method === "GET" && foldersMatch) {
      return json(200, {
        folders: [
          { id: "f-inbox", name: "Inbox", role: "inbox", unreadCount: 1, totalCount: 3 },
          { id: "f-sent", name: "Sent", role: "sent", unreadCount: 0, totalCount: 1 },
          { id: "f-drafts", name: "Drafts", role: "drafts", unreadCount: 0, totalCount: 0 },
          ...([...labels.values()].map((l) => ({ id: l.id, name: l.name, unreadCount: 0, totalCount: 0 }))),
        ],
      });
    }
    if (/\/messages\/(mark|star|label|move)$/.test(path) && method === "POST") {
      return json(200, { updated: true });
    }
    const labelsCreateMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/labels$/.exec(path);
    if (method === "POST" && labelsCreateMatch) {
      const data = JSON.parse(bodyText) as { name: string };
      const created = { id: `lbl-${labels.size + 1}`, name: data.name };
      labels.set(created.id, created);
      return json(200, created);
    }
    const labelItemMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/labels\/([^/]+)$/.exec(path);
    if (labelItemMatch) {
      const labelId = decodeURIComponent(labelItemMatch[2]!);
      if (method === "PATCH") {
        const data = JSON.parse(bodyText) as { name: string };
        const updated = { id: labelId, name: data.name };
        labels.set(labelId, updated);
        return json(200, updated);
      }
      if (method === "DELETE") {
        labels.delete(labelId);
        return json(200, { deleted: true });
      }
    }
    const draftMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/drafts(?:\/([^/]+))?$/.exec(path);
    if (draftMatch) {
      if (method === "POST" || method === "PUT") return json(200, { draftId: "draft-1", attachments: [] });
      if (method === "DELETE") return json(200, { deleted: true });
    }
    const blobDownloadMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/blobs\/([^/]+)$/.exec(path);
    if (method === "GET" && blobDownloadMatch) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from("attachment-bytes"));
      return;
    }
    const sendMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/send$/.exec(path);
    if (method === "POST" && sendMatch) {
      return json(200, { id: "msg-sent-1", messageId: "rfc-sent-1", submission: "sub-1", envId: "env-1", queued: true });
    }
    if (method === "GET" && path === "/internal/v1/delivery") {
      const sendId = parsed.searchParams.get("sendId") ?? "sub-1";
      if (sendId === "sub-empty") {
        return json(200, { items: [] });
      }
      if (sendId === "sub-multi") {
        return json(200, {
          items: [
            {
              sendId,
              state: "delivered",
              recipients: [{ recipient: "Bob@openworkspace.test", status: "queued", host: "mx1.local" }],
            },
            {
              sendId,
              state: "delivered",
              recipients: [
                { recipient: "carol@openworkspace.test", status: "failed", reason: "550 unknown user", tries: 3 },
                { recipient: "bob@openworkspace.test", status: "delivered", host: "mx1.local" },
              ],
            },
          ],
        });
      }
      return json(200, {
        items: [{
          sendId,
          state: "delivered",
          recipients: [{ recipient: "bob@openworkspace.test", status: "delivered", host: "mx.local" }],
        }],
      });
    }
    const rawMatch = /^\/internal\/v1\/mailboxes\/([^/]+)\/messages\/([^/]+)\/raw$/.exec(path);
    if (method === "GET" && rawMatch) {
      res.writeHead(200, { "content-type": "message/rfc822" });
      res.end("Subject: Raw\r\n\r\nRaw body\r\n");
      return;
    }

    return json(404, { code: "not_found", message: `Unmocked route ${method} ${path}` });
  });

  context.after(async () => {
    for (const c of sseClients) c.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return new Promise<{
    url: string;
    requests: RecordedRequest[];
    emitArrived: (payload: object) => void;
    setHealth: (ok: boolean) => void;
    triggerNextConflict: () => void;
  }>((resolve, reject) => {
    server.on("error", reject);
    server.listen(opts.listen, () => {
      const addr = server.address();
      const url = typeof addr === "string"
        ? `unix://${addr}`
        : `http://${addr!.address === "::" ? "127.0.0.1" : addr!.address}:${addr!.port}`;
      resolve({
        url,
        requests,
        emitArrived: (payload) => {
          for (const client of sseClients) {
            client.write(`event: arrived\ndata: ${JSON.stringify(payload)}\n\n`);
          }
        },
        setHealth: (ok) => { healthOk = ok; },
        triggerNextConflict: () => { forceConflict = true; },
      });
    });
  });
}

test("nativeClient & nativeProvider over HTTP support full mailbox CRUD, SSE watchInbox, errors, and outbound", async (t) => {
  const mock = await createMockNativeServer(t, { listen: { host: "127.0.0.1", port: 0 } });
  const repository = memoryMail();
  const provider = nativeProvider(
    async () => ({ url: mock.url, secret: SECRET }),
    { repository },
  );

  // Health & state
  const state = await provider.state("ws-1");
  assert.deepEqual(state, { configured: true, ready: true, server: "Open Workspace Mail" });

  mock.setHealth(false);
  const degraded = await provider.state("ws-1");
  assert.equal(degraded.configured, true);
  assert.equal(degraded.ready, false);
  mock.setHealth(true);

  const client = await provider.client("ws-1");

  // Every call sends Authorization Bearer + X-Workspace-Id + X-Request-Id
  assert.ok(mock.requests.some((r) =>
    r.headers.authorization === `Bearer ${SECRET}`
    && r.headers["x-workspace-id"] === "ws-1"
    && typeof r.headers["x-request-id"] === "string",
  ));

  // Domains, accounts, aliases, shared mailboxes
  assert.equal((await client.domains()).some((d) => d.name === "openworkspace.test"), true);
  await client.ensureDomain("acme.test");
  assert.equal((await client.domains()).some((d) => d.name === "acme.test"), true);
  await client.createUserMailbox("carol@acme.test", "Carol");
  assert.equal(await client.hasMailbox("carol@acme.test"), true);
  await client.setAlias("carol@acme.test", "info@acme.test", true);
  await client.createShared("support@openworkspace.test", "Support");
  await client.setSharedMember("support@openworkspace.test", "alice@openworkspace.test", true);
  await client.removeShared("support@openworkspace.test");

  // Search, thread, folders, labels, mark, star, move, drafts, download, send, delivery, original
  const listed = await provider.list("ws-1", "alice@openworkspace.test", { limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.subject, "Hello from Native");

  const thread = await provider.thread("ws-1", { address: "alice@openworkspace.test" }, "thr-1");
  assert.equal(thread?.messages.length, 1);

  const folders = await provider.folders!("ws-1", { address: "alice@openworkspace.test" });
  assert.ok(folders.folders.some((f) => f.folder === "inbox"));
  const lbl = await provider.createLabel!("ws-1", { address: "alice@openworkspace.test" }, "Projects");
  assert.equal(lbl.name, "Projects");
  const renamed = await provider.renameLabel!("ws-1", { address: "alice@openworkspace.test" }, lbl.id, "Active");
  assert.equal(renamed.name, "Active");
  await provider.label!("ws-1", { address: "alice@openworkspace.test" }, ["msg-1"], [lbl.id], []);
  await provider.deleteLabel!("ws-1", { address: "alice@openworkspace.test" }, lbl.id);

  await provider.mark("ws-1", { address: "alice@openworkspace.test" }, ["msg-1"], true);
  await provider.star!("ws-1", { address: "alice@openworkspace.test" }, "msg-1", async (_starred, set) => { await set(true); });
  await provider.move!("ws-1", { address: "alice@openworkspace.test" }, ["msg-1"], "archive");

  const draft = await provider.saveDraft!("ws-1", { address: "alice@openworkspace.test" }, {
    messageId: "draft-mid-1",
    from: "alice@openworkspace.test",
    to: ["bob@openworkspace.test"], subject: "Draft", text: "Hello",
    attachments: [{ name: "note.txt", type: "text/plain", bytes: new Uint8Array([1, 2, 3, 4, 5]) }],
  });
  assert.equal(draft.id, "draft-1");
  await provider.discardDraft!("ws-1", { address: "alice@openworkspace.test" }, draft.id);

  const blobBytes = await provider.download("ws-1", { address: "alice@openworkspace.test" }, { blobId: "b-1", name: "a.bin", type: "application/octet-stream", size: 16 });
  assert.equal(Buffer.from(blobBytes).toString("utf8"), "attachment-bytes");

  const sent = await provider.send("ws-1", { address: "alice@openworkspace.test" }, {
    send: "send-1", messageId: "mid-1", from: "alice@openworkspace.test",
    to: ["bob@openworkspace.test"], subject: "Hi", text: "Hello Bob",
  });
  assert.equal(sent.submission, "sub-1");
  const delivery = await provider.delivery!("ws-1", { address: "alice@openworkspace.test" }, "sub-1");
  assert.equal(delivery?.[0]?.status, "delivered");
  const multiDelivery = await provider.delivery!("ws-1", { address: "alice@openworkspace.test" }, "sub-multi");
  assert.deepEqual(multiDelivery, [
    { recipient: "bob@openworkspace.test", status: "delivered", host: "mx1.local" },
    { recipient: "carol@openworkspace.test", status: "failed", reason: "550 unknown user", tries: 3 },
  ]);
  assert.equal(await provider.delivery!("ws-1", { address: "alice@openworkspace.test" }, "sub-empty"), undefined);
  const raw = await provider.original!("ws-1", { address: "alice@openworkspace.test" }, "msg-1");
  assert.match(Buffer.from(raw).toString("utf8"), /Raw body/);

  // Signature, vacation, inbound, import, welcome, retainedAccess, submitOwn, dkimRecords
  const sig = await (await client.signature("alice@openworkspace.test")).set("sig-1", "Best,\nAlice", async () => {});
  assert.equal(sig.text, "Best,\nAlice");
  const vac = await (await client.vacation("alice@openworkspace.test")).update(
    { mailbox: "alice@openworkspace.test", expectedState: "1", enabled: true, message: { subject: "OOO", text: "Away" } },
    async () => {},
  );
  assert.equal(vac.enabled, true);

  const inbound = await client.deliverInbound("alice@openworkspace.test", {
    from: "bob@openworkspace.test", to: ["alice@openworkspace.test"], subject: "Inbound", text: "Yo", folder: "inbox",
  });
  assert.equal(inbound.id, "msg-inbound-1");
  const target = await client.importTarget("alice@openworkspace.test");
  assert.equal(target.account, "mb-alice");
  await client.importMessage("alice@openworkspace.test", {
    folder: "INBOX",
    from: [{ email: "bob@outside.test", name: "Bob" }],
    to: [{ email: "alice@openworkspace.test" }],
    subject: "Imported",
    messageId: "imported-mid-1@outside.test",
    text: "Imported message body",
    receivedAt: new Date().toISOString(),
  });
  await client.welcomeLocal("alice@openworkspace.test", "welcome-1", { subject: "Welcome", text: "Hello", language: "en-US" }, false);
  const retained = await client.retainedAccess("alice@openworkspace.test", "bob@openworkspace.test");
  assert.equal(retained.account, "mb-alice");
  assert.equal(retained.readerAccount, "mb-bob");

  // SSE watchInbox
  const ac = new AbortController();
  let listeningCount = 0;
  let changedCount = 0;
  const watchPromise = provider.watchInbox!(
    "ws-1",
    { address: "alice@openworkspace.test" },
    ac.signal,
    () => { listeningCount++; },
    () => { changedCount++; ac.abort(); },
  );
  await new Promise((r) => setTimeout(r, 40));
  mock.emitArrived({ messageId: "msg-99" });
  await watchPromise;
  assert.equal(listeningCount, 1);
  assert.equal(changedCount, 1);

  // ErrorBody mapping & 401 unauthorized mapping
  mock.triggerNextConflict();
  await assert.rejects(
    client.domains(),
    (err: WorkspaceError) => err.code === "conflict" && /Simulated conflict/.test(err.message),
  );
  const badClient = nativeClient({ url: mock.url, secret: "wrong-secret" }, { workspace: "ws-1" });
  await assert.rejects(
    badClient.domains(),
    (err: WorkspaceError) => err.code === "unavailable" && err.toBody().retryable === false && /bearer secret/i.test(err.message),
  );

  // nativeOutbound & dynamicSelfHostedOutbound
  const outbound = nativeOutbound({
    connection: async () => ({ url: mock.url, secret: SECRET }),
  });
  const outState = await outbound.state("ws-1");
  assert.deepEqual(outState, { ready: true });
  await outbound.submit("ws-1", {
    from: { address: "no-reply@openworkspace.test" },
    to: "bob@openworkspace.test",
    subject: "Invite",
    text: "Join us",
  });
  const dkim = await outbound.records!("ws-1", "openworkspace.test");
  assert.equal(dkim[0]?.name, "ow1._domainkey.openworkspace.test");

  // dynamicSelfHostedOutbound reads organization mail.native.* settings
  const storeValues: Record<string, Record<string, unknown>> = {
    "ws-dyn": { "mail.native.mode": "test", "mail.native.url": mock.url },
  };
  const settings = mailSettingsOf({
    async value<T>(key: string, scope: { organization: string }) {
      return storeValues[scope.organization]?.[key] as T | undefined;
    },
    async secret(key: string, scope: { organization: string }) {
      return key === "mail.native.secret" && scope.organization === "ws-dyn" ? SECRET : undefined;
    },
  }, { testing: true });
  const dynOut = dynamicSelfHostedOutbound({ settings });
  assert.equal((await dynOut.state("ws-dyn")).ready, true);
  assert.equal((await dynOut.state("ws-unconfigured")).ready, false);
});

test("nativeClient uses the local socket transport (unix://)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ow-native-uds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Node uses named pipes for socketPath on Windows and Unix domain sockets elsewhere.
  const sockPath = process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "mail.sock");
  const mock = await createMockNativeServer(t, { listen: { path: sockPath } });
  assert.ok(mock.url.startsWith("unix://"));

  const client = nativeClient({ url: mock.url, secret: SECRET }, { workspace: "ws-uds" });
  const health = await client.healthz();
  assert.equal(health.ok, true);
  const domains = await client.domains();
  assert.equal(domains[0]?.name, "openworkspace.test");
  assert.ok(mock.requests.some((r) =>
    r.headers.authorization === `Bearer ${SECRET}`
    && r.headers["x-workspace-id"] === "ws-uds",
  ));
});
