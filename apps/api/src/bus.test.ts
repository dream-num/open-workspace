import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBusNetwork } from "@open-workspace/server-core/bus";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Two machines of one cluster (N3): two servers on one PostgreSQL and one data directory, joined by a bus. A change
 * made through one reaches the live connections the other holds; a service turned off through one is off on the other
 * at once; with the bus stopped nothing committed is lost, and once it starts again the connections catch up (CL-06).
 * Each runs twice: on a bus in memory that stands for Valkey, given to each server, and on the bus on the Redis
 * protocol that WORKSPACE_BUS names, speaking to the RESP stand-in of tests/support, which the test stops and starts.
 * A cluster needs PostgreSQL, so this runs on PostgreSQL only.
 */

const MODULES = "organization,authorization,admin,files,drive,todos";
const support = fileURLToPath(new URL("../../../tests/support/resp-server.mjs", import.meta.url));
const { startRespServer } = await import(pathToFileURL(support).href) as {
  startRespServer(): Promise<{ url: string; stop(): Promise<void>; start(): Promise<void>; close(): Promise<void> }>;
};

type Kind = "memory" | "redis";

async function cluster(t: TestContext, kind: Kind) {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const data = mkdtempSync(join(tmpdir(), "workspace-bus-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const variables: Record<string, string> = { WORKSPACE_DATA: data, WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(), WORKSPACE_MODULES: MODULES };
  let outage: { stop(): Promise<void> | void; start(): Promise<void> | void };
  let first, second;
  if (kind === "memory") {
    const network = createBusNetwork();
    outage = network;
    first = await accountsServer(t, variables, undefined, { bus: network.connect() });
    second = await accountsServer(t, variables, undefined, { bus: network.connect() });
  } else {
    const valkey = await startRespServer();
    // Closed after the servers, whose own buses close with them.
    t.after(() => valkey.close());
    outage = valkey;
    first = await accountsServer(t, { ...variables, WORKSPACE_BUS: valkey.url });
    second = await accountsServer(t, { ...variables, WORKSPACE_BUS: valkey.url });
  }
  await second.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = second.server.app.server.address() as AddressInfo;
  return { outage, first, second, url: `ws://127.0.0.1:${port}${LIVE_ROUTE}` };
}

async function client(t: TestContext, url: string, headers: Headers) {
  const socket = new WebSocket(url, { protocols: [LIVE_PROTOCOL], headers });
  const received: LiveServerMessage[] = [];
  socket.onmessage = (message) => { received.push(JSON.parse(String(message.data))); };
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The live channel did not open.")); });
  t.after(() => socket.close());
  /** What each event received was about. */
  const names = () => received.flatMap((message) => message.type === "event" ? [(message as { event: EventEnvelope }).event.subject] : []);
  return {
    received, names,
    say: (message: object) => socket.send(JSON.stringify(message)),
    async until(ready: () => boolean, ms = 3000) {
      const end = Date.now() + ms;
      while (!ready()) {
        if (Date.now() > end) assert.fail(`Not received within ${ms} ms: ${JSON.stringify(received)}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
  };
}

const pause = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

for (const kind of ["memory", "redis"] as const) {
  test(`postgres, ${kind} bus: a change made through one machine reaches a live connection on another, and a service turned off on one is off on both`, async (t) => {
    const { first, second, url } = await cluster(t, kind);
    const ada = await first.person("ada", "owner");
    const file = (await first.call("POST", "/workspace-api/files", { kind: "doc", name: "Plans", parentId: null }, ada)).body.id as string;

    const live = await client(t, url, ada);
    live.say({ type: "subscribe", types: ["files.file.*"] });
    await pause(50);
    assert.equal((await first.capability("drive.file.update", { id: file, name: "Plans for 2027" }, ada)).status, 200);
    await live.until(() => live.names().includes(file), 2000);

    // Read once on the second machine, so that it keeps a copy of which services are off.
    const on = async (module: string) => ((await second.capability("workspace.module.list", {}, ada)).body as { id: string; on: boolean }[]).find((entry) => entry.id === module)?.on;
    assert.equal(await on("todos"), true);
    const turned = await first.capability("workspace.module.turn", { module: "todos", on: false }, ada);
    assert.equal(turned.status, 200, JSON.stringify(turned.body));
    await pause(100);
    assert.equal(await on("todos"), false, "the second machine dropped its copy when the first said it changed");
    assert.equal((await first.capability("workspace.module.turn", { module: "todos", on: true }, ada)).status, 200);
    await pause(100);
    assert.equal(await on("todos"), true);
  });

  test(`postgres, ${kind} bus: CL-06: the bus is stopped and started again; nothing committed is lost and the other machine's connections catch up`, async (t) => {
    const { outage, first, url } = await cluster(t, kind);
    const ada = await first.person("ada", "owner");
    const make = async (name: string) => (await first.call("POST", "/workspace-api/files", { kind: "doc", name, parentId: null }, ada)).body.id as string;
    const before = await make("Before");
    const live = await client(t, url, ada);
    live.say({ type: "subscribe", types: ["files.file.*"] });
    await pause(50);
    await first.capability("drive.file.update", { id: before, name: "Before, renamed" }, ada);
    await live.until(() => live.names().includes(before));

    await outage.stop();
    const during = await make("During");
    assert.equal((await first.capability("drive.file.update", { id: during, name: "During, renamed" }, ada)).status, 200, "people go on working while the bus is down");
    await pause();
    assert.ok(!live.names().includes(during), "a change made on another machine does not arrive while the bus is down");
    assert.equal((await first.call("GET", `/workspace-api/files/${during}`, undefined, ada)).body.name, "During, renamed", "nothing committed is lost");

    await outage.start();
    // The bus on the Redis protocol reconnects with a pause that grows to two seconds.
    await live.until(() => live.names().includes(during), 8000);
    const ids = live.received.flatMap((message) => message.type === "event" ? [message.event.id] : []);
    assert.equal(new Set(ids).size, ids.length, "nothing is sent twice");
  });
}
