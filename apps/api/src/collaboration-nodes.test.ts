import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { BUS_RETRY_SECONDS, createBusNetwork } from "@open-workspace/server-core/bus";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Collaboration on several machines (N4; docs/design/cluster.md, sections 6 and 14). Servers that share one database
 * and one bus stand for the `collab` machines of a cluster: the bus in memory stands for Valkey, and the test stops and
 * starts it. The Univer Server SDK's session tickets are kept on the bus, so a ticket one machine hands out opens a
 * session on another; what any machine commits is in the database, read through every other; and while the bus is
 * down a new session is refused with its retryable 503, the sessions already open go on, and nothing committed is lost.
 *
 * Whether one machine's commits reach the sessions another holds as they happen depends on the Univer license: the
 * SDK takes the pub/sub only with a license for several nodes. With the development license, which is for one node,
 * the endpoint runs without it (cluster.ts) and the test checks what holds then: a session recovers the change from
 * the revisions. With UNIVER_LICENSE and UNIVER_LICENSE_KEY for several nodes, it checks the broadcast too.
 */

const MODULES = "organization,authorization,files,drive,exchange,office";
/** Document tools run as tasks: each machine runs a worker beside its other roles, as `api,collab,worker` does. */
const WORKER = { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
type Server = Awaited<ReturnType<typeof accountsServer>>;

/** A request to a server's own listener, where the Univer Server SDK's routes are, as a browser sends it. */
function raw(port: number, method: string, path: string, headers: Headers): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: any }> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method, path, headers: { host: "127.0.0.1:4999", ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* Not JSON. */ }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
      });
    });
    sent.on("error", reject);
    sent.end();
  });
}

/** The status a WebSocket upgrade is answered with, when it is refused before it opens. */
function upgradeStatus(port: number, path: string, headers: Headers): Promise<number> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest({
      host: "127.0.0.1", port, path,
      headers: { host: "127.0.0.1:4999", connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
    });
    sent.on("response", (response) => { resolve(response.statusCode ?? 0); response.resume(); });
    sent.on("upgrade", (response, socket) => { socket.destroy(); resolve(response.statusCode ?? 101); });
    sent.on("error", reject);
    sent.end();
  });
}

const port = (server: Server) => (server.server.app.server.address() as AddressInfo).port;
const ticketPath = (unit: string) => `/universer-api/user/session-ticket?unitID=${encodeURIComponent(unit)}`;

/** A ticket for a session, asked of one machine. */
async function ticket(server: Server, who: Headers, unit: string) {
  const answer = await raw(port(server), "GET", ticketPath(unit), who);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const value = answer.body?.ticket ?? answer.body?.sessionTicket ?? answer.body?.data?.ticket;
  assert.equal(typeof value, "string", `a ticket in ${JSON.stringify(answer.body)}`);
  return value as string;
}

/** A collaboration session, as the editors' client opens it: the WebSocket with its ticket, HELLO, then JOIN of the unit. */
async function session(t: TestContext, server: Server, who: Headers, unit: string, sessionTicket: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port(server)}/universer-api/comb/connect?unitID=${encodeURIComponent(unit)}&sessionTicket=${encodeURIComponent(sessionTicket)}`, { headers: who } as never);
  const received: any[] = [];
  socket.onmessage = (message) => { received.push(JSON.parse(String(message.data))); };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("The collaboration session did not open."));
  });
  t.after(() => socket.close());
  const until = async (what: string, found: () => boolean, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!found()) {
      if (Date.now() > end) assert.fail(`${what} not received within ${ms} ms: ${JSON.stringify(received)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  socket.send(JSON.stringify({ cmd: 1, routeKey: "" }));
  await until("HELLO", () => received.some((message) => message.cmd === 1));
  socket.send(JSON.stringify({ cmd: 2, routeKey: unit, joinReq: { rooms: [{ roomID: unit, args: "" }] } }));
  await until("JOIN", () => received.some((message) => message.cmd === 2));
  const joined = received.find((message) => message.cmd === 2);
  /** The revisions of the changesets this session was sent as they were committed. */
  const revisions = () => received.flatMap((message) => message.cmd === 6 && message.collaMsg?.newCsEvent?.cs
    ? [Number(message.collaMsg.newCsEvent.cs.revision)] : []);
  return { joined, received, revisions, until, closed: () => socket.readyState === WebSocket.CLOSED };
}

/** What the people of these tests may do: one makes the sheet and shares it with the others as editors. */
async function people(server: Server) {
  const ada = await server.person("ada", "owner");
  const grace = await server.person("grace", "member");
  const alan = await server.person("alan", "member");
  const made = await server.call("POST", "/workspace-api/files", { kind: "sheet", name: "Budget", parentId: null }, ada);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.id as string;
  for (const user of ["grace", "alan"]) {
    const granted = await server.capability("drive.access.grant", { id, subject: { kind: "user", id: user }, role: "editor" }, ada);
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
  }
  assert.equal((await server.call("POST", `/workspace-api/files/${id}/unit`, {}, ada)).status, 200);
  return { ada, grace, alan, id };
}

const write = async (server: Server, who: Headers, id: string, cell: string, value: string) => {
  const answer = await server.capability("office.sheet.write", { id, cell, rows: [[value]] }, who);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
};
const read = async (server: Server, who: Headers, id: string, range: string) => {
  const answer = await server.capability("office.sheet.read", { id, range }, who);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.values as unknown[][];
};
const revisionOf = async (server: Server, who: Headers, id: string) => (await server.call("POST", `/workspace-api/files/${id}/unit`, {}, who)).body.revision as number;

for (const database of ["sqlite", "postgres"] as const) {
  test(`CL-06: while the bus is down a new collaboration session is refused with its retryable 503; editing goes on and catches up after (${database})`, async (t) => {
    const variables: Record<string, string> = { WORKSPACE_MODULES: MODULES, ...WORKER };
    if (database === "postgres") {
      const pg = await startTestPostgres();
      t.after(() => pg.stop());
      Object.assign(variables, { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() });
    }
    const network = createBusNetwork();
    const machine = await accountsServer(t, variables, undefined, { bus: network.connect() });
    await machine.server.app.listen({ port: 0, host: "127.0.0.1" });
    const { ada, grace, id } = await people(machine);
    await write(machine, ada, id, "A1", "Before");
    const open = await session(t, machine, grace, id, await ticket(machine, grace, id));
    const before = await revisionOf(machine, ada, id);

    network.stop();
    // A new session: its ticket, and a WebSocket with a ticket handed out before, are both refused, to be tried again.
    const refused = await raw(port(machine), "GET", ticketPath(id), ada);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.headers["retry-after"], String(BUS_RETRY_SECONDS));
    assert.deepEqual([refused.body.code, refused.body.retryable, refused.body.retryAfter], ["unavailable", true, BUS_RETRY_SECONDS]);
    assert.match(refused.body.message, /Nothing that was saved is lost/);
    const kept = await ticket(machine, ada, id).catch(() => undefined);
    assert.equal(kept, undefined);
    assert.equal(await upgradeStatus(port(machine), `/universer-api/comb/connect?unitID=${id}&sessionTicket=anything-at-all-here`, ada), 503);
    // What was open goes on, and what is committed meanwhile is kept.
    await write(machine, ada, id, "A2", "During");
    assert.equal(await revisionOf(machine, ada, id), before + 1);
    assert.equal(open.closed(), false, "a session open before the bus went down stays open");

    network.start();
    // Back: new sessions open, and they start from everything committed.
    const after = await session(t, machine, ada, id, await ticket(machine, ada, id));
    assert.ok(after.joined, "a session opens once the bus is back");
    const snapshot = await raw(port(machine), "GET", `/universer-api/snapshot/2/unit/${id}/rev/0`, ada);
    assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body).slice(0, 500));
    assert.deepEqual(await read(machine, grace, id, "A1:A2"), [["Before"], ["During"]]);
  });
}

test("CL-01: two collab machines share session tickets, three people edit one sheet through either, and one machine stopped loses nothing (postgres)", async (t) => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const data = mkdtempSync(join(tmpdir(), "workspace-collab-nodes-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const variables = { WORKSPACE_DATA: data, WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(), WORKSPACE_MODULES: MODULES, ...WORKER };
  // accountsServer reads its supplied environment. A licensed qualification must reach both real SDK endpoints.
  const issued = process.env.UNIVER_LICENSE || process.env.UNIVER_LICENSE_KEY ? { UNIVER_LICENSE: process.env.UNIVER_LICENSE ?? "", UNIVER_LICENSE_KEY: process.env.UNIVER_LICENSE_KEY ?? "" } : {};
  Object.assign(variables, issued);
  const network = createBusNetwork();
  const first = await accountsServer(t, variables, undefined, { bus: network.connect() });
  const second = await accountsServer(t, variables, undefined, { bus: network.connect() });
  for (const machine of [first, second]) await machine.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { ada, grace, alan, id } = await people(first);
  // How collaboration runs is the deployment's administrators' to read, in Admin and as a capability; with a license
  // for one node the machines say so, and what to do.
  await first.database.accounts.addAdministrator("olga@example.com", Date.now());
  const olga = await first.person("olga", "admin");
  await first.database.accounts.claimAdministrator("olga@example.com", "olga");
  const state = await second.capability("exchange.collaboration.get", {}, olga);
  assert.equal(state.status, 200, JSON.stringify(state.body));
  assert.equal((await second.capability("exchange.collaboration.get", {}, ada)).status, 403, "an organization's owner does not administer the deployment");
  const several = state.body.mode === "several";
  if (issued.UNIVER_LICENSE || issued.UNIVER_LICENSE_KEY) assert.equal(several, true, "the supplied qualification license must enable SDK pub/sub on both machines");
  assert.ok(several || state.body.mode === "refused", JSON.stringify(state.body));
  const notes = await first.server.notes();
  assert.equal(notes.some((note) => note.includes("needs a Univer license for several nodes") && note.includes("open-workspace license set")), !several);

  // A ticket handed out by one machine opens a session on the other, once.
  const handed = await ticket(first, grace, id);
  const graceOnSecond = await session(t, second, grace, id, handed);
  assert.ok(graceOnSecond.joined);
  assert.notEqual(await upgradeStatus(port(first), `/universer-api/comb/connect?unitID=${id}&sessionTicket=${encodeURIComponent(handed)}`, grace), 101, "a ticket opens one session");
  const alanOnFirst = await session(t, first, alan, id, await ticket(second, alan, id));

  // Three people change the sheet, through either machine; every change is confirmed in order.
  const start = await revisionOf(first, ada, id);
  await write(first, ada, id, "A1", "Ada");
  await write(second, grace, id, "A2", "Grace");
  await write(first, alan, id, "A3", "Alan");
  assert.equal(await revisionOf(second, ada, id), start + 3);
  assert.deepEqual(await read(second, ada, id, "A1:A3"), [["Ada"], ["Grace"], ["Alan"]]);
  // Document tools run as tasks, which whichever machine's worker claims them commits: a background submission. With
  // the pub/sub of a license for several nodes every session hears every change as it is committed, wherever it was.
  // Without it a session hears what its own machine committed, and finds the rest in the revisions, as the client
  // fetches what it missed: nothing confirmed is lost either way.
  const all = [start + 1, start + 2, start + 3];
  if (several) {
    for (const each of [graceOnSecond, alanOnFirst]) await each.until("every change, from both machines", () => all.every((revision) => each.revisions().includes(revision)));
  }
  for (const each of [graceOnSecond, alanOnFirst]) assert.ok(each.revisions().every((revision) => all.includes(revision)), JSON.stringify(each.revisions()));
  const missing = await raw(port(first), "GET", `/universer-api/snapshot/2/unit/${id}/fetchmissing?from=${start}&to=${start + 3}`, alan);
  assert.equal(missing.status, 200, JSON.stringify(missing.body).slice(0, 500));
  for (const revision of all) assert.match(JSON.stringify(missing.body), new RegExp(`"revision":${revision}\\b`), `revision ${revision} among what a client fetches`);

  // One machine stops: it ends the sessions it held, whose editors reconnect to the other; editing goes on there,
  // and nothing confirmed is lost.
  await first.server.close();
  await alanOnFirst.until("the stopped machine ending its session", () => alanOnFirst.closed());
  await write(second, grace, id, "A4", "After");
  assert.deepEqual(await read(second, alan, id, "A1:A4"), [["Ada"], ["Grace"], ["Alan"], ["After"]]);
  await graceOnSecond.until("the change after the stop", () => graceOnSecond.revisions().includes(start + 4));
  const again = await session(t, second, alan, id, await ticket(second, alan, id));
  assert.ok(again.joined, "the people of the stopped machine open their sessions again on the other");
});
