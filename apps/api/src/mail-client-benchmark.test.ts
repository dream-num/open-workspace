import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mailClients } from "./testing-mail-clients.ts";
import { nativeMailServer } from "./testing-mail-native.ts";

// Like C16 in stalwartlabs/benchmarks, keep the connections open and time
// each APPEND separately. Do not make faster sessions wait for a slower one.
const sessions = 16;
const folder = "Append benchmark";
const uid = { uid: true };
type Server = NonNullable<Awaited<ReturnType<typeof nativeMailServer>>>;

function option(name: string, fallback: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(value) && value >= 1 && value <= max, name);
  return value;
}

function distribution(samples: number[]) {
  const ordered = samples.slice().sort((a, b) => a - b);
  const percentile = (p: number) => Number(ordered[Math.ceil(p * ordered.length) - 1].toFixed(2));
  return { count: ordered.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1) };
}

async function account(server: Server, n: number) {
  const user = "bench" + n;
  const address = user + "@openworkspace.test";
  const person = await server.srv.person(user, "member");
  await server.nativeAdmin.createUserMailbox(address, user);
  await server.ok("mail.admin.binding.set", { user, address, bound: true });
  const token = await server.ok<{ secret: string }>("mail.app.password.create", { name: "Benchmark" }, person);
  return { user: address, pass: token.secret };
}

function message(index: number, bytes: number) {
  const headers = "From: sender@bench.test\r\nSubject: Sample " + index + "\r\nMessage-ID: <sample-" + index + "@bench.test>\r\n\r\n";
  const body = "0123456789abcdefghijklmnopqrstuvwxyz".repeat(2) + "\r\n";
  const text = (headers + body.repeat(Math.ceil(bytes / body.length))).slice(0, bytes - 2).replace(/\r$/, " ");
  return Buffer.from(text + "\r\n");
}

async function verifyCopies(t: TestContext, server: Server, auth: Awaited<ReturnType<typeof account>>, expected: Map<number, number>, bytes: number) {
  const reader = mailClients(server, auth).imap(t);
  await reader.connect();
  const state = await reader.mailboxOpen(folder);
  assert.equal(state.exists, expected.size);
  const ids = await reader.search({ all: true }, uid);
  assert.deepEqual(ids, [...expected.keys()].sort((a, b) => a - b));
  // Bound the bytes buffered by the client even for the 1 MiB workload.
  const page = Math.min(250, Math.floor(8 * 1024 * 1024 / bytes));
  for (let i = 0; i < ids.length; i += page) {
    const rows = await reader.fetchAll(ids.slice(i, i + page), { uid: true, source: true }, uid);
    for (const row of rows) {
      const index = expected.get(row.uid);
      assert.ok(index !== undefined);
      assert.ok(row.source?.equals(message(index, bytes)), "mismatched source at UID " + row.uid);
      expected.delete(row.uid);
    }
  }
  assert.equal(expected.size, 0);
  await reader.logout();
}

test("C16: independent APPEND sessions with UID and byte verification", { timeout: 900_000 }, async (t) => {
  const size = option("WORKSPACE_TEST_MAIL_KIB", 4, 1024);
  assert.ok([4, 64, 1024].includes(size));
  const bytes = size * 1024;
  const perSession = option("WORKSPACE_TEST_MAIL_APPENDS", 2, 10_000);
  const users = option("WORKSPACE_TEST_MAIL_USERS", sessions, sessions);
  assert.ok(users === 1 || users === sessions);
  const mode = process.env.WORKSPACE_TEST_MAIL_MODE ?? "cluster";
  assert.ok(mode === "postgres" || mode === "cluster" || mode === "sqlite");
  const server = await nativeMailServer(t, mode);
  if (!server) return;
  const accounts = [];
  for (let i = 0; i < users; i++) accounts.push(await account(server, i));
  const clients = Array.from({ length: sessions }, (_, lane) =>
    mailClients(lane % 2 && server.secondary ? server.secondary : server, accounts[lane % users]).imap(t));
  for (const [lane, client] of clients.entries()) {
    await client.connect();
    if (lane < users) await client.mailboxCreate(folder);
  }
  const expected = accounts.map(() => new Map<number, number>());
  const samples: number[] = [];
  const start = performance.now();
  const ends = await Promise.all(clients.map(async (client, lane) => {
    const mailbox = expected[lane % users];
    for (let i = 0; i < perSession; i++) {
      const index = i * sessions + lane;
      const raw = message(index, bytes);
      assert.equal(raw.length, bytes);
      const at = performance.now();
      const result = await client.append(folder, raw);
      samples.push(performance.now() - at);
      assert.ok(result && result.uid);
      assert.ok(!mailbox.has(result.uid), "duplicate APPENDUID");
      mailbox.set(result.uid, index);
    }
    const end = performance.now();
    await client.logout();
    return end;
  }));
  const rate = samples.length * 1000 / (Math.max(...ends) - start);
  await server.secondary?.stop();
  for (const [i, auth] of accounts.entries()) {
    assert.equal(expected[i].size, perSession * sessions / users);
    await verifyCopies(t, server, auth, expected[i], bytes);
  }
  t.diagnostic(JSON.stringify({ mode, users, sessions, bytes, perSecond: Number(rate.toFixed(2)), ms: distribution(samples) }));
});
