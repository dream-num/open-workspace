import assert from "node:assert/strict";
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addMailTest, releaseUrl, startMailTest, STALWART, waitForMailTest, waitForOwnedMail } from "./mail.testing.mjs";

/*
 * `ows add mail --test` (E1, MAIL-011, MAT-01) end to end on this machine, with the JMAP stand-in of
 * tests/support packed as a release archive in Stalwart's place: fetched, checked by its checksum, unpacked, set to
 * listen on the loopback address only and to refuse other domains, Alice and Bob made and writing to each other, run
 * again without losing anything, and run by `ows start` with the mail still there. The same acceptance runs
 * on the checksummed upstream release when WORKSPACE_TEST_STALWART=1 is selected.
 */

const standIn = fileURLToPath(new URL("../../tests/support/jmap-server.mjs", import.meta.url));
const loadClient = () => import("@open-workspace/mail-server/stalwart");

async function fakeRelease(root: string) {
  const program = join(root, "program");
  await mkdir(program, { recursive: true });
  await copyFile(standIn, join(program, "stalwart"));
  const archive = join(root, "stalwart-test.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", program, "stalwart"]);
  const bytes = await readFile(archive);
  const release = { version: "0.0.0-test", assets: { "test-os": { file: "stalwart-test.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex") } } };
  const url = releaseUrl(release.version, "stalwart-test.tar.gz");
  const fetched: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const address = String(input);
    if (address === url) { fetched.push(address); return new Response(bytes); }
    return fetch(input, init);
  }) as typeof fetch;
  const launch = (binary: string, args: string[], options: SpawnOptions) => spawn(process.execPath, [binary, ...args], options);
  return { release, fetcher, fetched, launch };
}

test("the pinned release names upstream's macOS ARM64 archive with its checksum", () => {
  const asset = STALWART.assets["darwin-arm64"];
  assert.equal(asset.file, "stalwart-aarch64-apple-darwin.tar.gz");
  assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  assert.equal(releaseUrl(STALWART.version, asset.file), `https://github.com/stalwartlabs/stalwart/releases/download/v${STALWART.version}/stalwart-aarch64-apple-darwin.tar.gz`);
});

for (const backend of ["stand-in", "upstream"] as const) test(`${backend}: add mail --test sets up Alice and Bob, keeps their mail on a retry and runs them at start (MAT-01)`, {
  timeout: 120_000, skip: backend === "upstream" && process.env.WORKSPACE_TEST_STALWART !== "1" && "set WORKSPACE_TEST_STALWART=1 to fetch and run the pinned release",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workspace-mail-test-"));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        await closed;
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const stand = backend === "stand-in" ? await fakeRelease(root) : undefined;
  const cached = process.env.WORKSPACE_TEST_STALWART_ARCHIVE;
  const asset = STALWART.assets[`${process.platform}-${process.arch}` as keyof typeof STALWART.assets];
  const upstreamFetch = cached && asset ? async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    String(input) === releaseUrl(STALWART.version, asset.file) ? new Response(await readFile(cached)) : fetch(input, init) : undefined;
  const options = stand ? { platform: "test-os", release: stand.release, fetch: stand.fetcher, launch: stand.launch } : { fetch: upstreamFetch };
  const data = join(root, "data");
  const lines: string[] = [];
  const log = (line: string) => { lines.push(line); };

  const first = await addMailTest({ data, ...options, loadClient, log });
  if (stand) assert.equal(stand.fetched.length, 1);
  assert.ok(lines.some((line) => line.includes("Made alice@openworkspace.test")));
  assert.ok(lines.some((line) => line.includes("exchanged a message")));
  const file = join(data, "mail", "connection.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  // The output says where and who, never the secrets.
  assert.ok(lines.every((line) => !line.includes(first.secret) && !line.includes(first.passwords.alice)));

  // Run again, as after a failure: the release is not fetched again, the secrets and accounts are kept.
  lines.length = 0;
  const second = await addMailTest({ data, ...options, loadClient, log });
  if (stand) assert.equal(stand.fetched.length, 1);
  assert.equal(second.secret, first.secret);
  assert.equal(second.port, first.port);
  assert.ok(!lines.some((line) => line.startsWith("Made")), lines.join("\n"));

  // `ows start`: the instance runs beside the server, which is told where it is; the mail is still there.
  const env: Record<string, string | undefined> = {};
  child = await startMailTest(data, env, stand?.launch);
  assert.ok(child);
  assert.deepEqual({ ...env, WORKSPACE_MAIL_STALWART_SECRET: env.WORKSPACE_MAIL_STALWART_SECRET === first.secret }, {
    WORKSPACE_MAIL_STALWART_MODE: "test", WORKSPACE_MAIL_STALWART_URL: `http://127.0.0.1:${first.port}`, WORKSPACE_MAIL_STALWART_USER: "admin", WORKSPACE_MAIL_STALWART_SECRET: true,
  });
  const { stalwartClient } = await loadClient();
  const client = stalwartClient({ url: env.WORKSPACE_MAIL_STALWART_URL!, user: "admin", secret: first.secret });
  await waitForMailTest(child, first);
  // Both runs' welcome messages are in Bob's inbox: nothing was lost when the instance stopped and started.
  assert.equal((await client.list("bob@openworkspace.test", 10)).filter((email) => email.subject === "Welcome to Open Workspace mail").length, 2);
  assert.deepEqual((await client.accounts()).map((account) => account.address).sort(), ["alice@openworkspace.test", "bob@openworkspace.test"]);

  // A deployment that names its own mail server keeps it, and nothing is started.
  assert.equal(await startMailTest(data, { WORKSPACE_MAIL_STALWART_URL: "https://mail.example.com" }, stand?.launch), undefined);
});

test("mail readiness requires a domain list and detects a process exit during a pending request", { timeout: 5000 }, async (t) => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => { child.kill(); });
  const connection = { port: 1, user: "test", secret: "fixture" };
  let probes = 0;
  const warmup: typeof fetch = async (_input, init) => {
    assert.ok(init?.headers && init.body);
    assert.equal(new Headers(init.headers).get("authorization"), "Basic " + Buffer.from("test:fixture").toString("base64"));
    assert.equal(JSON.parse(String(init.body)).methodCalls[0][0], "x:Domain/get");
    probes++;
    const result = ["x:Domain/get", { list: [] }, "ready"];
    if (probes === 1) return Response.json({ methodResponses: [result] }, { status: 401 });
    if (probes === 2) return Response.json({ methodResponses: [["Email/get", { list: [] }, "ready"]] });
    if (probes === 3) return Response.json({ methodResponses: [["x:Domain/get", { list: [] }, "other"]] });
    if (probes === 4) return Response.json({ methodResponses: [result, result] });
    if (probes === 5) return Response.json({ methodResponses: [["x:Domain/get", {}, "ready"]] });
    return Response.json({ methodResponses: [result] });
  };
  await waitForMailTest(child, connection, warmup);
  assert.equal(probes, 6);
  const started = Promise.withResolvers<void>();
  const fetcher = (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.ok(init?.signal);
    const signal = init.signal;
    started.resolve();
    return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const waiting = waitForMailTest(child, connection, fetcher);
  await started.promise;
  child.stdin.end();
  await assert.rejects(waiting, /Stalwart stopped before JMAP was ready \(0\)/);
});

test("readiness identifies a missing owned listener and HTTP refusal without exposing the response", async (t) => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => child.kill());
  const connection = { port: 1, user: "test", secret: "private-test-value" };
  await assert.rejects(waitForOwnedMail(child, connection, () => assert.fail("a foreign listener must never be asked"), 3000),
    { message: /^Stalwart did not answer the authenticated JMAP readiness check within 3 seconds \(\d+ probes, waiting for the process to own its loopback listener\)\.$/ });
  await assert.rejects(waitForMailTest(child, connection, async () => new Response(connection.secret, { status: 401 }), 300),
    { message: /^Stalwart did not answer the authenticated JMAP readiness check within 0\.3 seconds \(\d+ probes, HTTP 401\)\.$/ });
});

test("mail readiness closes a stalled response, retries, and aborts a pending body on child exit", { timeout: 12_000 }, async (t) => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => { child.kill(); });
  const firstClosed = Promise.withResolvers<void>(), thirdStarted = Promise.withResolvers<void>(), thirdClosed = Promise.withResolvers<void>();
  let probes = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { methodCalls } = JSON.parse(Buffer.concat(chunks).toString());
    if (request.headers.authorization !== "Basic " + Buffer.from("operator:fixture").toString("base64") || methodCalls[0][0] !== "x:Domain/get") {
      response.writeHead(403).end();
      return;
    }
    probes++;
    response.writeHead(200, { "content-type": "application/json" });
    if (probes === 2) {
      response.end(JSON.stringify({ methodResponses: [["x:Domain/get", { list: [] }, "ready"]] }));
      return;
    }
    response.once("close", probes === 1 ? firstClosed.resolve : thirdClosed.resolve);
    response.write('{"methodResponses":');
    if (probes === 3) thirdStarted.resolve();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connection = { port: address.port, user: "operator", secret: "fixture" };
  await waitForMailTest(child, connection);
  await firstClosed.promise;
  assert.equal(probes, 2);
  const waiting = waitForMailTest(child, connection);
  await thirdStarted.promise;
  child.stdin.end();
  await assert.rejects(waiting, /Stalwart stopped before JMAP was ready/);
  await thirdClosed.promise;
  assert.equal(probes, 3);
});

test("add mail --test runs nothing whose checksum differs, and says which platforms it supports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workspace-mail-refused-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { release, fetcher } = await fakeRelease(root);
  const tampered = { ...release, assets: { "test-os": { ...release.assets["test-os"], sha256: "0".repeat(64) } } };
  await assert.rejects(addMailTest({ data: join(root, "a"), platform: "test-os", release: tampered, fetch: fetcher, loadClient, log: () => {} }), /does not match its pinned checksum/);
  await assert.rejects(stat(join(root, "a", "mail", "stalwart-0.0.0-test", "stalwart")));
  await assert.rejects(addMailTest({ data: join(root, "b"), platform: "plan9-mips", release, fetch: fetcher, loadClient, log: () => {} }), /runs on test-os for now, and this machine is plan9-mips/);
});
