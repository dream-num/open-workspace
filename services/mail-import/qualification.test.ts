import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as secureConnect } from "node:tls";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { emptyDovecotMailbox } from "@open-workspace/mail-server/testing/dovecot";
import { addMailTest, releaseUrl, startMailTest, STALWART, waitForMailTest } from "../../apps/server/mail.testing.mjs";
import { qualifyMigration } from "../../apps/api/src/testing-mail-import.ts";
import { createImportWorker } from "./server.ts";
import { copyMailbox } from "./copy.ts";
import { startImportProcess } from "./testing-import-process.ts";
import { populateSearchHistory } from "./testing-search-history.ts";

const execute = promisify(execFile);
const archivePath = process.env.WORKSPACE_TEST_STALWART_ARCHIVE;
const vandelayPath = process.env.WORKSPACE_TEST_VANDELAY_ARCHIVE;
const dovecotFile = process.env.WORKSPACE_TEST_DOVECOT_FIXTURE;
const measureRate = process.env.WORKSPACE_TEST_MAIL_IMPORT_RATE === "1";
const restartWorker = process.env.WORKSPACE_TEST_MAIL_IMPORT_RESTART === "1";
const webRoot = process.env.WORKSPACE_TEST_MAIL_IMPORT_WEB_ROOT;
const measureSearch = process.env.WORKSPACE_TEST_MAIL_SEARCH_SCALE === "1";
const domain = "openworkspace.test";
const alice = `alice@${domain}`, bob = `bob@${domain}`;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Call = [string, Record<string, unknown>, string];

async function unusedPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return address.port;
}

function message(id: string, sender = alice, recipient = `Bob <${bob}>`, body = "An unchanged body.") {
  return Buffer.from([
    `From: Alice <${sender}>`, `To: ${recipient}`, `Subject: Migration ${id}`, `Message-ID: <${id}@${domain}>`,
    "Date: Mon, 8 Mar 2021 12:00:00 +0000", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="test"',
    "", "--test", "Content-Type: text/plain; charset=utf-8", "", body, "--test",
    "Content-Type: image/png", "Content-ID: <inline>", "Content-Disposition: inline", "Content-Transfer-Encoding: base64", "", "AQID",
    "--test", 'Content-Type: application/octet-stream; name="data.bin"', "Content-Disposition: attachment", "Content-Transfer-Encoding: base64",
    "", "BAUG", "--test--", "",
  ].join("\r\n"));
}

test("MAT-11 to MAT-13: real IMAP mail keeps its bytes, time, marks and all folders across interrupted and incremental exports", {
  skip: !dovecotFile && !measureRate && !measureSearch && !restartWorker && (!archivePath || !vandelayPath) ? "set the Stalwart and Vandelay archive paths for this machine" : false,
  timeout: measureSearch ? 30 * 60_000 : webRoot ? 5 * 60_000 : 120_000,
}, async (t) => {
  if (measureRate) assert.ok(dovecotFile, "MAIL-095 requires the separate Dovecot fixture.");
  if (dovecotFile || measureSearch || restartWorker) assert.ok(archivePath && vandelayPath && process.env.WORKSPACE_TEST_DATABASE_URL,
    "Native migration qualification requires both archives and the test PostgreSQL URL.");
  const dovecot: { port: number; passwords: Record<string, string> } | undefined =
    dovecotFile ? JSON.parse(await readFile(dovecotFile, "utf8")) : undefined;
  const platform = `${process.platform}-${process.arch}`;
  assert.ok(platform === "darwin-arm64" || platform === "linux-x64", "Run the pinned native qualification on macOS ARM64 or Linux x86-64.");
  const native = platform === "darwin-arm64"
    ? { folder: "vandelay-aarch64-apple-darwin", sha256: "239da7b19d3c1b92c7e8d27556f45870c1c29826015dfcc009e5f1e80c8240a0" }
    : { folder: "vandelay-x86_64-unknown-linux-gnu", sha256: "adc6c985515f27c2288b60e5638c67ab9993e66154d6f0de6d5f152f974dbbc0" };
  const directory = await mkdtemp(join(tmpdir(), "workspace-vandelay-"));
  const workspace = join(directory, "workspace");
  let child: Awaited<ReturnType<typeof startMailTest>>;
  async function stop() {
    if (child && child.exitCode === null && !child.signalCode) {
      const close = once(child, "exit"); child.kill("SIGTERM"); await close;
    }
    child = undefined;
  }
  try {
    assert.equal(hash(await readFile(vandelayPath!)), native.sha256);
    await execute("tar", ["-xzf", vandelayPath!, "-C", directory, native.folder + "/vandelay"]);
    const binary = join(directory, native.folder, "vandelay");
    assert.match((await execute(binary, ["--version"])).stdout, /1\.0\.8/);
    const asset = STALWART.assets[platform];
    const connection = await addMailTest({
      data: workspace, log: () => {}, loadClient: () => import("@open-workspace/mail-server/stalwart"),
      fetch: async (input: Parameters<typeof fetch>[0], options?: RequestInit) => String(input) === releaseUrl(STALWART.version, asset.file)
        ? new Response(await readFile(archivePath!)) : fetch(input, options),
    });
    const base = `http://127.0.0.1:${connection.port}`;
    const additionalPasswords = new Map<string, string>();
    function headers(login: string) {
      const secret = login === "admin" ? connection.secret : additionalPasswords.get(login) ?? connection.passwords[login.split("@")[0]];
      return { authorization: `Basic ${Buffer.from(`${login}:${secret}`).toString("base64")}` };
    }
    async function jmap(login: string, calls: Call[]) {
      const response = await fetch(base + "/jmap/", { method: "POST", headers: { ...headers(login), "content-type": "application/json" },
        body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap", "urn:ietf:params:jmap:mail"], methodCalls: calls }) });
      assert.equal(response.status, 200);
      const { methodResponses } = await response.json();
      for (const [method, answer] of methodResponses) {
        assert.notEqual(method, "error", answer.type);
        for (const field of ["notCreated", "notUpdated", "notImported"]) assert.deepEqual(Object.keys(answer[field] ?? {}), []);
      }
      return Object.fromEntries(methodResponses.map(([, answer, id]: Call) => [id, answer]));
    }
    async function start() {
      child = await startMailTest(workspace, {});
      assert.ok(child);
      await waitForMailTest(child, connection);
    }
    await start();
    const port = await unusedPort(), oauthPort = await unusedPort();
    const cert = join(directory, "imap.crt"), keyFile = join(directory, "imap.key"), openssl = join(directory, "imap.cnf");
    await writeFile(openssl, "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n");
    await execute("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", openssl, "-keyout", keyFile, "-out", cert]);
    const pinned = await readFile(cert, "utf8");
    await jmap("admin", [
      ["x:Certificate/set", { create: { test: { certificate: { "@type": "File", filePath: cert },
        privateKey: { "@type": "File", filePath: keyFile } } } }, "tls"],
      ["x:Imap/set", { update: { singleton: { allowPlainTextAuth: true } } }, "config"],
      ["x:NetworkListener/set", { create: { source: { name: "migration-source", protocol: "imap", bind: { [`127.0.0.1:${port}`]: true }, useTls: false }, oauth: { name: "migration-oauth", protocol: "imap", bind: { [`127.0.0.1:${oauthPort}`]: true }, useTls: true, implicitTls: true } } }, "listener"],
    ]);
    await stop(); await start();
    async function session(login: string) {
      const response = await fetch(base + "/.well-known/jmap", { headers: headers(login) });
      assert.equal(response.status, 200);
      return response.json();
    }
    const source = await session(alice), target = await session(bob);
    const sourceId = source.primaryAccounts["urn:ietf:params:jmap:mail"], targetId = target.primaryAccounts["urn:ietf:params:jmap:mail"];
    assert.equal(new URL(target.apiUrl).origin, base);
    const { boxes } = await jmap(alice, [["Mailbox/set", { accountId: sourceId, create: {
      parent: { name: "Migration" }, first: { name: "Archive", parentId: "#parent" }, second: { name: "Receipts", parentId: "#parent" },
    } }, "boxes"]]);
    const first = boxes.created.first.id, second = boxes.created.second.id;
    const arrival = "2021-03-08T12:34:56Z";
    async function seed(id: string, folders: string[], seen: boolean, bytes = message(id), recipient = alice, account = recipient === alice ? sourceId : targetId) {
      const uploadUrl = source.uploadUrl.replace("{accountId}", account);
      const uploaded = await fetch(uploadUrl, { method: "POST", headers: { ...headers(recipient), "content-type": "message/rfc822" }, body: bytes });
      assert.ok(uploaded.ok);
      const { blobId } = await uploaded.json();
      await jmap(recipient, [["Email/import", { accountId: account, emails: { item: {
        blobId, mailboxIds: Object.fromEntries(folders.map((id) => [id, true])), keywords: seen ? { $seen: true, $answered: true } : { $flagged: true }, receivedAt: arrival,
      } } }, "import"]]);
    }
    async function snapshot(login: string, accountId: string) {
      const { boxes } = await jmap(login, [["Mailbox/get", { accountId, ids: null, properties: ["id", "name", "parentId"] }, "boxes"]]);
      const parent = boxes.list.find((row: { name: string }) => row.name === "Migration");
      if (!parent) return [];
      const names = new Map<string,string>(boxes.list.filter((row: { parentId: string }) => row.parentId === parent.id).map((row: { id: string; name: string }) => [row.id, row.name]));
      const limit = source.capabilities["urn:ietf:params:jmap:core"].maxObjectsInGet;
      assert.ok(Number.isInteger(limit) && limit > 0);
      const filter = { operator: "OR", conditions: [...names.keys()].map(inMailbox => ({ inMailbox })) };
      const messages = [];
      for (let position = 0; ; ) {
        const { page } = await jmap(login, [["Email/query", { accountId, filter, position, limit, calculateTotal: true }, "page"]]);
        if (page.ids.length) {
          const { found } = await jmap(login, [["Email/get", { accountId, ids: page.ids,
            properties: ["id", "blobId", "mailboxIds", "keywords", "receivedAt", "messageId", "hasAttachment"] }, "found"]]);
          assert.equal(found.list.length, page.ids.length);
          messages.push(...found.list);
        }
        position += page.ids.length;
        if (position === page.total) break;
        assert.ok(page.ids.length && position < page.total);
      }
      const output = [];
      for (const email of messages as { id: string; blobId: string; mailboxIds: Record<string,boolean>; keywords: Record<string,boolean>; receivedAt: string; messageId: string[]; hasAttachment: boolean }[]) {
        const raw = await fetch(`${base}/jmap/download/${accountId}/${email.blobId}/mail.eml`, { headers: headers(login) });
        assert.equal(raw.status, 200);
        output.push({ id: email.id, message: email.messageId[0], hash: hash(new Uint8Array(await raw.arrayBuffer())), arrival: email.receivedAt,
          folders: Object.keys(email.mailboxIds).map((id) => names.get(id)).sort(), flags: Object.keys(email.keywords).filter((key) => ["$answered","$flagged","$seen"].includes(key)).sort(),
          attachment: email.hasAttachment });
      }
      return output;
    }
    async function teamMailboxes(engine: string) {
      const { domains } = await jmap("admin", [["x:Domain/get", { ids: null, properties: ["name"] }, "domains"]]);
      const domainId = domains.list.find((item: { name: string }) => item.name === domain)?.id;
      assert.ok(domainId);
      async function mailbox(name: string) {
        const address = name + "@" + domain, password = randomUUID();
        const { made } = await jmap("admin", [["x:Account/set", { create: { user: { "@type": "User", name, domainId,
          credentials: { 0: { "@type": "Password", secret: password } } } } }, "made"]]);
        assert.ok(made.created.user.id);
        additionalPasswords.set(address, password);
        const account = (await session(address)).primaryAccounts["urn:ietf:params:jmap:mail"];
        assert.ok(account);
        return { address, password, account };
      }
      async function source(name: string) {
        if (dovecot) {
          const address = name + "@legacy.example.test";
          return emptyDovecotMailbox(dovecot.port, address, dovecot.passwords[address]);
        }
        const from = await mailbox(name);
        const { boxes } = await jmap(from.address, [["Mailbox/set", { accountId: from.account, create: {
          parent: { name: "Migration" }, archive: { name: "Archive", parentId: "#parent" },
        } }, "boxes"]]);
        const folder = boxes.created.archive.id;
        return { ...from, port, append: (bytes: Buffer, read: boolean) => seed("", [folder], read, bytes, from.address, from.account),
          snapshot: () => snapshot(from.address, from.account) };
      }
      const people = [];
      // Both sources will have a first message with the same Message-ID in an identically named folder.
      for (const owner of ["ada", "grace"]) {
        const from = await source(engine + "-old-" + owner), to = await mailbox(engine + "-new-" + owner);
        const expected: { hash: string; flags: string[] }[] = [];
        async function add(id: string) {
          const bytes = message(id, from.address, to.address, owner + " private " + id);
          const read = expected.length === 0;
          await from.append(bytes, read);
          expected.push({ hash: hash(bytes), flags: read ? ["$answered", "$seen"] : ["$flagged"] });
        }
        await add("shared-message-id");
        async function countTarget() {
          const { found } = await jmap(to.address, [["Email/query", { accountId: to.account, calculateTotal: true, limit: 1 }, "found"]]);
          assert.equal(typeof found.total, "number");
          return found.total;
        }
        const load = measureRate && "appendBatch" in from ? {
          async seed(prefix: string, count: number) {
            const messages = Array.from({ length: count }, (_, index) => message(prefix + index, from.address, to.address));
            await from.appendBatch(messages, false);
            expected.push(...messages.map(bytes => ({ hash: hash(bytes), flags: ["$flagged"] })));
          },
          count: countTarget,
        } : undefined;
        people.push({ owner, source: from.address, target: to.address, password: from.password, port: from.port, load,
          ...(restartWorker && { burst: { count: countTarget, async seed(n: number) {
            for (let i = 0; i < n; i++) await add("restart-" + i);
          } } }),
          addLater: () => add("late-" + owner),
          async verify(copied: number) {
            const originals = await from.snapshot(), received = await snapshot(to.address, to.account);
            assert.deepEqual(originals.map(row => row.hash).sort(), expected.map(row => row.hash).sort());
            assert.deepEqual(received.map(row => row.hash).sort(), expected.slice(0, copied).map(row => row.hash).sort());
            for (const row of [...originals, ...received]) {
              assert.deepEqual(row.folders, ["Archive"]);
              assert.deepEqual(row.flags, expected.find(item => item.hash === row.hash)?.flags);
              assert.equal(row.arrival, arrival);
            }
          } });
      }
      return people;
    }
    await seed("original", [first, second], false);
    await seed("read", [first], true);
    const before = await snapshot(alice, sourceId);
    assert.equal(before.length, 2);
    const archive = join(directory, "account.sqlite");
    const options = { binary, archive, source: { server: { host: "127.0.0.1", port, security: "none" as const }, user: alice, password: connection.passwords.alice },
      target: { url: base, account: targetId, user: bob, password: connection.passwords.bob }, include: ["^Migration($|/)"] };
    // Interrupt the actual exporter at the second Email/import, after one reply was committed on the real target.
    const interrupt = new AbortController();
    let imported = 0;
    const proxy = createHttpServer(async (request, response) => {
      try {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(Buffer.from(part));
        const body = Buffer.concat(parts);
        const post = request.method === "POST";
        const submission = request.url === "/jmap/" && post && JSON.parse(body.toString()).methodCalls.some(([name]: Call) => name === "Email/import");
        if (submission && imported === 1) {
          interrupt.abort();
          response.writeHead(503).end();
          return;
        }
        const upstream = await fetch(base + request.url, { method: request.method, headers: {
          authorization: request.headers.authorization ?? "", "content-type": request.headers["content-type"] ?? "application/octet-stream",
        }, ...(post && { body }) });
        let bytes = Buffer.from(await upstream.arrayBuffer());
        if (request.url === "/.well-known/jmap" && upstream.ok) {
          const session = JSON.parse(bytes.toString());
          for (const key of ["apiUrl", "uploadUrl", "downloadUrl"]) session[key] = session[key].replace(base, proxyUrl);
          bytes = Buffer.from(JSON.stringify(session));
        }
        if (submission && upstream.ok) {
          const result = JSON.parse(bytes.toString()).methodResponses.find(([name]: Call) => name === "Email/import");
          imported += Object.keys(result?.[1].created ?? {}).length;
        }
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" }).end(bytes);
      } catch { response.writeHead(500).end(); }
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    assert.ok(address && typeof address === "object");
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    try {
      await assert.rejects(copyMailbox({ ...options, signal: interrupt.signal, target: { ...options.target, url: proxyUrl } }), { name: "AbortError" });
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
    assert.equal(imported, 1);
    const partial = await snapshot(bob, targetId);
    assert.equal(partial.length, 1);
    const initial = await copyMailbox(options);
    assert.equal(initial.written.email.created, 1);
    assert.equal(initial.written.email.skipped, 1);
    const withoutAccountIds = (rows: Awaited<ReturnType<typeof snapshot>>) => rows.map(({ id, ...message }) => message).sort((a, b) => a.message.localeCompare(b.message));
    const copied = await snapshot(bob, targetId);
    assert.deepEqual(withoutAccountIds(copied), withoutAccountIds(before));
    assert.ok(copied.some((message) => message.id === partial[0].id));
    assert.deepEqual(await snapshot(alice, sourceId), before);
    assert.ok(copied.every((message) => message.arrival === arrival && message.attachment));
    const replay = await copyMailbox(options);
    assert.equal(replay.written.email.created, 0);
    assert.equal(replay.written.email.skipped, 2);
    assert.deepEqual(await snapshot(bob, targetId), copied);
    await seed("arrived-later", [second], false);
    assert.equal((await copyMailbox(options)).written.email.created, 1);
    const after = await snapshot(bob, targetId);
    assert.equal(after.length, 3);
    assert.deepEqual(after.filter((message) => copied.some((earlier) => earlier.id === message.id)), copied);
    assert.deepEqual(withoutAccountIds(after), withoutAccountIds(await snapshot(alice, sourceId)));
    // Two independent deliveries can have the same Message-ID, MIME bytes and arrival time. Their distinct source
    // OBJECTIDs must produce two separate JMAP emails even when the source folders differ.
    await seed("independent", [first], false);
    await seed("independent", [second], false);
    const distinct = await copyMailbox(options);
    assert.equal(distinct.written.email.created, 2);
    const independents = (await snapshot(bob, targetId)).filter((email) => email.message === `independent@${domain}`);
    assert.equal(new Set(independents.map((email) => email.id)).size, 2);
    assert.deepEqual(independents.map((email) => email.folders).sort(), [["Archive"], ["Receipts"]]);
    // A late, independent message can reuse a Message-ID, timestamp, flags and folders. Its MIME bytes still differ.
    const verified = { ...options, verified: {} };
    const old = await copyMailbox(verified);
    assert.equal(old.progress!.failures.length, 0);
    const countBefore = (await snapshot(bob, targetId)).length;
    const late = Buffer.from(message("read").toString().replace("An unchanged body.", "An alternate body."));
    await seed("read", [first], true, late);
    const incremental = await copyMailbox(verified);
    assert.equal(incremental.progress!.failures.length, 0);
    const selected = incremental.progress!.folders.find(row => row.folder.endsWith("Archive"))!;
    assert.equal(selected.copied, 1);
    const afterCopy = await snapshot(bob, targetId);
    assert.equal(afterCopy.length, countBefore + 1);
    assert.ok(afterCopy.some(row => row.hash === hash(late)));
    const repeated = await copyMailbox(verified);
    assert.equal(repeated.progress!.folders.reduce((sum, row) => sum + row.copied, 0), 0);
    assert.deepEqual(await snapshot(bob, targetId), afterCopy);
    // With no source receipt, bytes and date alone cannot adopt unrelated mail with a different mark or an extra folder.
    const targetFolders = await jmap(bob, [["Mailbox/get", { accountId: targetId, ids: null, properties: ["id", "name", "parentId"] }, "boxes"]]);
    const targetParent = targetFolders.boxes.list.find((box: { name: string }) => box.name === "Migration").id;
    const targetBox = (name: string) => targetFolders.boxes.list.find((box: { name: string; parentId: string }) => box.name === name && box.parentId === targetParent).id;
    await seed("lost-receipt", [first], true);
    await seed("lost-receipt", [targetBox("Archive")], false, message("lost-receipt"), bob);
    await seed("lost-receipt", [targetBox("Archive"), targetBox("Receipts")], true, message("lost-receipt"), bob);
    const candidates = (await snapshot(bob, targetId)).filter(row => row.message === "lost-receipt@" + domain);
    assert.equal(candidates.length, 2);
    const marked = await copyMailbox(verified);
    assert.equal(marked.progress!.folders.find(folder => folder.folder === "Migration/Archive")!.copied, 1);
    const matched = (await snapshot(bob, targetId)).filter(row => row.message === "lost-receipt@" + domain);
    assert.equal(matched.length, 3);
    assert.deepEqual(matched.filter(row => candidates.some(old => old.id === row.id)), candidates);
    // A process that lost its receipt after the real target commit must find that third, exact match.
    const ledger = new DatabaseSync(join(directory, "receipts.sqlite"));
    try { ledger.prepare("DELETE FROM receipts WHERE target=?").run(matched.find(row => !candidates.some(old => row.id === old.id))!.id); }
    finally { ledger.close(); }
    const reconciled = await copyMailbox(verified);
    assert.equal(reconciled.progress!.folders.reduce((sum, row) => sum + row.copied, 0), 0);
    assert.deepEqual((await snapshot(bob, targetId)).filter(row => row.message === "lost-receipt@" + domain), matched);
    // Refuse one actual Email/import while continuing to forward reads, folder setup and MIME upload to Stalwart.
    const limited = createHttpServer(async (request, response) => {
      try {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(Buffer.from(part));
        const body = Buffer.concat(parts), post = request.method === "POST";
        if (post && request.url === "/jmap/" && JSON.parse(body.toString()).methodCalls.some(([name]: Call) => name === "Email/import")) {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ methodResponses: [
            ["Email/import", { accountId: targetId, notCreated: { item: { type: "overQuota" } } }, "a"],
          ] }));
          return;
        }
        const upstream = await fetch(base + request.url, { method: request.method, headers: {
          authorization: request.headers.authorization ?? "", "content-type": request.headers["content-type"] ?? "application/octet-stream",
        }, ...(post && { body }) });
        let bytes = Buffer.from(await upstream.arrayBuffer());
        if (request.url === "/.well-known/jmap" && upstream.ok) {
          const state = JSON.parse(bytes.toString());
          for (const field of ["apiUrl", "uploadUrl", "downloadUrl"]) state[field] = state[field].replace(base, limitedUrl);
          bytes = Buffer.from(JSON.stringify(state));
        }
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" }).end(bytes);
      } catch { response.writeHead(500).end(); }
    });
    limited.listen(0, "127.0.0.1");
    await once(limited, "listening");
    const socket = limited.address();
    assert.ok(socket && typeof socket === "object");
    const limitedUrl = "http://127.0.0.1:" + socket.port;
    await seed("quota-failure", [first], false);
    try {
      const refused = await copyMailbox({ ...verified, target: { ...verified.target, url: limitedUrl } });
      assert.equal(refused.progress!.failures.length, 1);
      const failure = refused.progress!.failures[0];
      assert.deepEqual(Object.keys(failure).sort(), ["folder", "reason", "size", "uid"]);
      assert.deepEqual([failure.folder, failure.size, failure.reason], ["Migration/Archive", message("quota-failure").length, "disk_full"]);
      assert.ok(failure.uid > 0);
    } finally { limited.closeAllConnections(); await new Promise<void>(resolve => limited.close(() => resolve())); }
    await seed("after-quota", [second], false);
    const retry = await copyMailbox({ ...verified, verified: { retryOnly: true } });
    assert.equal(retry.progress!.failures.length, 0);
    assert.equal(retry.progress!.folders.reduce((sum, folder) => sum + folder.copied, 0), 1);
    const afterRetry = await snapshot(bob, targetId);
    assert.ok(afterRetry.some(row => row.hash === hash(message("quota-failure"))));
    assert.ok(!afterRetry.some(row => row.hash === hash(message("after-quota"))));
    await t.test("the source authorizes the native copy with its own mail-only OAuth token", async () => {
      // The source's own OAuth server issues this token for the disposable Alice account, with mail scope only.
      const client = "migration-test";
      await jmap("admin", [["x:OAuthClient/set", { create: { test: { clientId: client, description: "IMAP migration qualification",
        scopes: { mail: true }, grantTypes: { deviceCode: true } } } }, "client"]]);
      const device = await fetch(base + "/auth/device", { method: "POST", body: new URLSearchParams({ client_id: client, scope: "urn:ietf:params:oauth:scope:mail" }) });
      const request = await device.json();
      assert.equal(device.status, 200, request.error);
      const consent = await fetch(base + "/api/auth", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "authDevice", accountName: alice, accountSecret: connection.passwords.alice, code: request.user_code, consent: true }) });
      assert.equal(consent.status, 200);
      const exchanged = await fetch(base + "/auth/token", { method: "POST", body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: client, device_code: request.device_code }) });
      const tokenResult = await exchanged.json();
      assert.equal(exchanged.status, 200, tokenResult.error);
      assert.ok(typeof tokenResult.access_token === "string");
      // Test-only local transport. Stalwart offers SASL OAuth only over TLS. The bridge validates its dedicated
      // ephemeral certificate and forwards the real authentication and mail bytes without touching the Mac trust store.
      const handshake = secureConnect({ host: "127.0.0.1", port: oauthPort, servername: "localhost", ca: pinned });
      try { await once(handshake, "secureConnect"); }
      finally { handshake.destroy(); }
      const bridge = createServer(socket => {
        const secure = secureConnect({ host: "127.0.0.1", port: oauthPort, servername: "localhost", ca: pinned });
        secure.on("error", () => socket.destroy());
        socket.on("error", () => secure.destroy());
        secure.on("close", () => socket.destroy());
        socket.on("close", () => secure.destroy());
        socket.pipe(secure).pipe(socket);
      });
      bridge.listen(0, "127.0.0.1");
      await once(bridge, "listening");
      try {
        const local = bridge.address();
        assert.ok(local && typeof local === "object");
        await seed("oauth-batch", [first], true);
        const oauthDirectory = await mkdtemp(join(directory, "oauth-job-"));
        const oauth = await copyMailbox({ ...verified, archive: join(oauthDirectory, "archive.sqlite"), source: { server: { ...options.source.server, port: local.port }, user: alice, token: tokenResult.access_token } });
        assert.equal(oauth.progress!.failures.length, 0);
        assert.ok((await snapshot(bob, targetId)).some(row => row.hash === hash(message("oauth-batch"))));
      } finally { await new Promise<void>(resolve => bridge.close(() => resolve())); }
    });
    if (measureSearch) {
      const upload = await fetch(target.uploadUrl.replace("{accountId}", targetId), { method: "POST",
        headers: { ...headers(bob), "content-type": "application/octet-stream" }, body: Buffer.from("synthetic attachment") });
      assert.ok(upload.ok);
      const { blobId } = await upload.json();
      await populateSearchHistory({
        accountId: targetId, address: bob, domain, directory, blobId, arrival,
        maxObjectsInSet: target.capabilities["urn:ietf:params:jmap:core"].maxObjectsInSet,
        call: async (method, args) => (await jmap(bob, [[method, args, "answer"]])).answer,
      });
    }
    for (const engine of ["sqlite", "postgres"] as const) {
      await t.test(engine + ": the public HTTP and MCP task copies into real Stalwart and erases only its private archive", {
        skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
      }, async sub => {
        const marker = "api-" + engine, sharedMarker = "shared-only-" + engine;
        const sender = `archive-${engine}@${domain}`, shared = `support-${engine}@${domain}`;
        const privateBytes = message(marker, sender);
        const workerDirectory = join(directory, "native-worker-" + engine), token = randomUUID();
        const native = restartWorker ? await startImportProcess({ directory: workerDirectory, token, binary, port: await unusedPort() }) : undefined;
        const importTokens = new Map<string, string>();
        async function embeddedWorker() {
          const worker = await createImportWorker({ directory: workerDirectory, token, binary, copy: async options => {
            if (!["imap.gmail.com", "outlook.office365.com"].includes(options.source.server.host)) return copyMailbox(options);
            // Only an explicitly enrolled fixture address may exercise a slow cloud transfer. No provider hostname is opened.
            assert.ok(options.source.user.endsWith("@renewal.example.test") && options.source.token);
            const previous = importTokens.get(options.source.user);
            if (!previous) {
              importTokens.set(options.source.user, options.source.token);
              await once(options.signal!, "abort");
            } else {
              assert.notEqual(options.source.token, previous, "the resumed native attempt received a fresh scoped access token");
            }
            return { read: {}, written: {} };
          } });
          worker.server.listen(0, "127.0.0.1");
          await once(worker.server, "listening");
          sub.after(() => worker.close());
          const socket = worker.server.address();
          assert.ok(socket && typeof socket === "object");
          return "http://127.0.0.1:" + socket.port;
        }
        if (native) sub.after(() => native.close());
        const workerUrl = native?.url ?? await embeddedWorker();
        await qualifyMigration(sub, { engine, directory: workerDirectory, workerUrl, restartWorker: native, token, base, port, source: alice, target: bob, password: connection.passwords.alice,
          serverSecret: connection.secret, teamMailboxes: () => teamMailboxes(engine), teamProvider: dovecot ? "Dovecot" : "Stalwart",
          ...(webRoot && { webRoot, webPort: await unusedPort(),
            personalBrowser: async (options: { origin: string; cookie: string; allowImport(value: boolean): Promise<unknown> }) =>
              (await import("../../tests/support/personal-mail-import-browser.ts")).personalMigrationPage({
                ...options, source: alice, target: bob, engine, imapPort: port, privatePassword: connection.passwords.alice, screenshots: process.env.WORKSPACE_TEST_MAIL_IMPORT_SCREENSHOTS,
              }),
            browser: async (options: { origin: string; cookie: string }) => (await import("../../tests/support/mail-import-browser.ts")).migrationPage({
              ...options, source: alice, target: bob, engine, imapPort: port, privatePassword: connection.passwords.alice, screenshots: process.env.WORKSPACE_TEST_MAIL_IMPORT_SCREENSHOTS,
            }) }),
          search: { sender, shared, privateSubject: "Migration " + marker, sharedSubject: "Migration " + sharedMarker, arrival, measureSearch,
            ...(webRoot && {
              browser: async (options: { origin: string; cookie: string; revoke(): Promise<void> }) =>
                (await import("../../tests/support/imported-mail-search.ts")).importedMailSearch({ ...options, mailbox: bob, shared, sender,
                  privateSubject: "Migration " + marker, sharedSubject: "Migration " + sharedMarker }),
            }),
            async seedShared() {
              const { accounts } = await session(bob);
              const entry = Object.entries(accounts as Record<string, { isPersonal: boolean; name: string }>).find(([, account]) =>
                !account.isPersonal && [shared, shared.split("@")[0]].includes(account.name.toLowerCase()));
              assert.ok(entry, "The native server must expose the shared account to its member");
              const { boxes } = await jmap(bob, [["Mailbox/get", { accountId: entry[0], ids: null, properties: ["role", "id"] }, "boxes"]]);
              const inbox = boxes.list.find((box: { role?: string }) => box.role === "inbox");
              assert.ok(inbox);
              await seed(sharedMarker, [inbox.id], false, message(sharedMarker, sender), bob, entry[0]);
            } },
          beforeCopy: () => seed(marker, [second], true, privateBytes),
          beforePersonal: () => seed(marker + "-personal", [first], false),
          async allowSourceLogin(allowed) {
            const accounts = await jmap("admin", [["x:Account/get", { ids: null, properties: ["emailAddress"] }, "accounts"]]);
            const account = (accounts.accounts.list as { id: string; emailAddress: string }[]).find(row => row.emailAddress === alice);
            assert.ok(account);
            await jmap("admin", [["x:Account/set", { update: { [account.id]: { credentials: { 0: { "@type": "Password",
              secret: allowed ? connection.passwords.alice : randomUUID() } } } } }, "changed"]]);
          },
          async checkPersonal(count = 1) { assert.equal((await snapshot(bob, targetId)).filter(row => row.hash === hash(message(marker + "-personal"))).length, count); },
          async checkTarget() { assert.equal((await snapshot(bob, targetId)).filter(row => row.hash === hash(privateBytes)).length, 1); } });
      });
    }
    assert.ok(!(await readdir(directory)).some((name) => name.startsWith(".mail-export-")));
  } finally {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
});
