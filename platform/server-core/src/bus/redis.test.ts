import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { BUS_RETRY_SECONDS, type Bus } from "./bus.ts";
import { createRedisBus, type RedisBus, type RedisBusOptions } from "./redis.ts";

/*
 * The bus on the Redis protocol (redis.ts, N3), on three servers: the RESP stand-in of tests/support, which always
 * runs; a real Valkey or Redis 7.2 or later when WORKSPACE_TEST_REDIS_URL names one, reached through a TCP gate that
 * the tests close and open as a network that fails; and a real one in cluster mode when
 * WORKSPACE_TEST_REDIS_CLUSTER_URL names one of its nodes, whose connections the tests drop with CLIENT KILL. Each
 * test has a namespace of its own, so that runs sharing a server do not hear each other.
 */

interface Gate { port: number; stop(): Promise<void>; start(): Promise<void>; close(): Promise<void> }
interface StandIn extends Gate { url: string; log: string[][] }
const support = fileURLToPath(new URL("../../../../tests/support/resp-server.mjs", import.meta.url));
const { startRespServer, startGate } = await import(pathToFileURL(support).href) as {
  startRespServer(options?: { port?: number }): Promise<StandIn>;
  startGate(host: string, port: number): Promise<Gate>;
};

/** A server the tests run on: how to reach it, and how to make it fail and recover. */
interface Target {
  urls: string[];
  cluster: boolean;
  /** Takes the bus away and brings it back; absent where only connections can be dropped. */
  outage?: { stop(): Promise<void>; start(): Promise<void> };
  /** Drops every connection of the buses, which come back by themselves. */
  drop?(): Promise<void>;
  /** The sharded channels with subscribers, on a cluster. */
  shardChannels?(): Promise<string[]>;
  close(): Promise<void>;
}

const targets: { name: string; skip: string | false; make(): Promise<Target> }[] = [
  {
    name: "the RESP stand-in", skip: false,
    async make() {
      const server = await startRespServer();
      return { urls: [server.url], cluster: false, outage: server, close: () => server.close() };
    },
  },
  {
    name: "Valkey, standalone", skip: process.env.WORKSPACE_TEST_REDIS_URL ? false : "WORKSPACE_TEST_REDIS_URL names no Valkey or Redis 7.2 or later",
    async make() {
      const url = new URL(process.env.WORKSPACE_TEST_REDIS_URL!);
      const gate = await startGate(url.hostname, Number(url.port || 6379));
      const through = new URL(url);
      through.hostname = "127.0.0.1";
      through.port = String(gate.port);
      return { urls: [through.toString()], cluster: false, outage: gate, close: () => gate.close() };
    },
  },
  {
    name: "Valkey, cluster mode", skip: process.env.WORKSPACE_TEST_REDIS_CLUSTER_URL ? false : "WORKSPACE_TEST_REDIS_CLUSTER_URL names no node of a Valkey or Redis 7.2 or later cluster",
    async make() {
      const urls = process.env.WORKSPACE_TEST_REDIS_CLUSTER_URL!.split(",").map((url) => url.trim());
      const { createCluster } = await import("redis");
      const admin = createCluster({ rootNodes: urls.map((url) => ({ url })), RESP: 2 });
      admin.on("error", () => {});
      await admin.connect();
      return {
        urls, cluster: true,
        async drop() {
          for (const node of admin.masters) {
            const client = await admin.nodeClient(node);
            await client.sendCommand(["CLIENT", "KILL", "TYPE", "pubsub"]);
            await client.sendCommand(["CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes"]);
          }
        },
        async shardChannels() {
          const all: string[] = [];
          for (const node of admin.masters) all.push(...await (await admin.nodeClient(node)).sendCommand(["PUBSUB", "SHARDCHANNELS"]) as string[]);
          return all;
        },
        close: async () => { admin.destroy(); },
      };
    },
  },
];

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, ready: () => boolean, ms = 8_000) {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) assert.fail(`${what} did not happen within ${ms} ms.`);
    await settle(20);
  }
}

for (const { name, skip, make } of targets) {
  describe(name, { skip }, () => {
    let target: Target;
    const open: Bus[] = [];
    before(async () => { target = await make(); });
    after(async () => {
      for (const bus of open) await bus.close();
      await target?.close();
    });
    /** Two machines on the same server, in a namespace of their own. */
    async function machines(more: Partial<RedisBusOptions> = {}) {
      const namespace = `test-${randomUUID()}:`;
      const made: RedisBus[] = [];
      for (let i = 0; i < 2; i++) made.push(await createRedisBus({ urls: target.urls, namespace, checkMs: 50, ...more }));
      open.push(...made);
      return made as [RedisBus, RedisBus];
    }

    test("says whether the server is a cluster, and is shared and up", async () => {
      const [first] = await machines();
      assert.equal(first.cluster, target.cluster);
      assert.equal(first.shared, true);
      assert.equal(first.state(), "up");
      first.ready();
    });

    test("RT1: concurrent admissions share one sliding window across machines", async () => {
      let at = 100_000;
      const peers = await machines({ now: () => at });
      const accepted = await Promise.all(Array.from({ length: 12 }, (_, i) => peers[i % 2].admit("first", 3, 60_000)));
      assert.equal(accepted.filter(Boolean).length, 3);
      assert.equal(await peers[1].admit("other", 3, 60_000), true);
      at += 59_999;
      assert.equal(await peers[0].admit("first", 3, 60_000), false);
      at++;
      assert.equal(await peers[1].admit("first", 3, 60_000), true);
    });

    test("RT1: the first publish after a recipient subscription is acknowledged reaches every local device", async () => {
      const [first, second] = await machines();
      const heard: string[] = [];
      const topic = "workspace.events.recipient." + randomUUID();
      const stop = second.subscribe(topic, text => heard.push("phone " + text));
      const end = second.subscribe(topic, text => heard.push("laptop " + text));
      await second.subscribed!(topic);
      assert.equal(await first.publish(topic, "first"), true);
      await until("both devices hearing the first event", () => heard.length === 2);
      assert.deepEqual(heard.sort(), ["laptop first", "phone first"]);
      stop();
      await second.subscribed!(topic);
      await first.publish(topic, "next");
      await until("the remaining device hearing the second event", () => heard.length === 3);
      assert.equal(heard[2], "laptop next");
      end();
      await assert.rejects(second.subscribed!(topic));
    });

    test("a message published reaches every machine subscribed to its channel, the publisher's included, and no other channel", async () => {
      const [first, second] = await machines();
      const heard: string[] = [];
      first.subscribe("notes", (message) => heard.push(`first ${message}`));
      const stop = second.subscribe("notes", (message) => heard.push(`second ${message}`));
      second.subscribe("other", (message) => heard.push(`other ${message}`));
      await settle(100);
      if (target.shardChannels) assert.ok((await target.shardChannels()).some((channel) => channel.endsWith(":notes")), "on a cluster, channels are sharded");
      assert.equal(await first.publish("notes", "one"), true);
      await until("both machines hearing it", () => heard.length === 2);
      assert.deepEqual(heard.sort(), ["first one", "second one"]);
      stop();
      await settle(100);
      await second.publish("notes", "two");
      await until("the first machine hearing it", () => heard.length === 3);
      await settle(100);
      assert.deepEqual(heard.slice(2), ["first two"], "a machine that stopped listening hears nothing more");
      await second.close();
      await first.publish("other", "three");
      await settle(100);
      assert.equal(heard.length, 3, "a closed bus hears nothing");
    });

    test("presence is seen from every machine, runs out unless said again, and keeps nothing once everyone left", async () => {
      let clock = Date.now();
      const [first, second] = await machines({ now: () => clock });
      await first.presence.put("doc-1", "ada", "editing", 60_000);
      await second.presence.put("doc-1", "grace", "reading", 1_000);
      assert.deepEqual(await second.presence.list("doc-1"), [
        { member: "ada", value: "editing", expiresAt: clock + 60_000 },
        { member: "grace", value: "reading", expiresAt: clock + 1_000 },
      ]);
      await first.presence.put("doc-1", "grace", "editing", 2_000);
      assert.deepEqual((await first.presence.list("doc-1")).map((entry) => `${entry.member} ${entry.value}`), ["ada editing", "grace editing"], "said again, an entry takes its new value");
      clock += 30_000;
      assert.deepEqual((await second.presence.list("doc-1")).map((entry) => entry.member), ["ada"], "an entry not said again runs out");
      await second.presence.remove("doc-1", "ada");
      assert.deepEqual(await first.presence.list("doc-1"), []);
      assert.deepEqual(await first.presence.list("doc-2"), [], "a group nobody was in is empty");
    });

    test("a value put by one machine is taken once, by whichever machine asks first, and runs out unless taken", async () => {
      const [first, second] = await machines();
      await first.once.put("ticket-1", "for ada", 60_000);
      await first.once.put("ticket-2", "for grace", 1);
      const taken = await Promise.all([second.once.take("ticket-1"), first.once.take("ticket-1")]);
      assert.deepEqual(taken.filter(Boolean), ["for ada"], "of two machines that take it at once, one gets it");
      assert.equal(await second.once.take("ticket-1"), undefined);
      await settle(20);
      assert.equal(await second.once.take("ticket-2"), undefined, "a value not taken in time runs out");
      assert.equal(await second.once.take("never"), undefined);
    });

    test("CL-06: connections dropped come back by themselves, subscribed again, and say since when they were down", async (t) => {
      if (!target.drop) return t.skip("this server is taken away whole instead");
      const [first, second] = await machines();
      const resumed: number[] = [];
      const heard: string[] = [];
      second.onResume((since) => resumed.push(since));
      second.subscribe("notes", (message) => heard.push(message));
      await settle(100);
      await target.drop();
      await until("the bus coming back", () => resumed.length > 0 && first.state() === "up" && second.state() === "up");
      await settle(200);
      await first.publish("notes", "back");
      await until("a message after the outage", () => heard.includes("back"));
    });

    test("CL-06: while the server is away the bus refuses with a retryable 503 and sends nothing; back, it is subscribed again and says since when", async (t) => {
      if (!target.outage) return t.skip("only connections can be dropped on this server");
      const [first, second] = await machines();
      const heard: string[] = [];
      const resumed: number[] = [];
      second.subscribe("notes", (message) => heard.push(message));
      second.onResume((since) => resumed.push(since));
      await settle(100);
      const before = Date.now();
      await target.outage.stop();
      await until("the bus going down", () => first.state() === "down" && second.state() === "down");
      assert.throws(() => first.ready(), (error: unknown) => {
        assert.ok(isWorkspaceError(error));
        assert.equal(error.code, "unavailable");
        assert.deepEqual([error.toBody().retryable, error.toBody().retryAfter], [true, BUS_RETRY_SECONDS]);
        return true;
      });
      assert.equal(await first.publish("notes", "lost"), false, "a message is a hint: publishing while down says it did not leave, and throws nothing");
      await assert.rejects(first.presence.put("room", "ada", "here", 1000), /not answering/);
      await assert.rejects(first.once.put("ticket", "for ada", 1000), /not answering/);

      await target.outage.start();
      await until("the bus coming back", () => first.state() === "up" && second.state() === "up" && resumed.length > 0);
      assert.ok(resumed[0]! >= before && resumed[0]! <= Date.now(), "each machine learns since when it may have missed something");
      await first.publish("notes", "back");
      await until("a message after the outage", () => heard.includes("back"));
      assert.deepEqual(heard, ["back"]);
      first.ready();
    });
  });
}

test("a bus that does not answer stops the server from starting, and the message never carries the password", async () => {
  const server = await startRespServer();
  const url = `redis://workspace:not-to-be-seen@127.0.0.1:${server.port}`;
  await server.close();
  await assert.rejects(createRedisBus({ urls: [url], connectTimeoutMs: 1_000 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /WORKSPACE_BUS names did not answer/);
    assert.ok(!error.message.includes("not-to-be-seen"));
    return true;
  });
});

test("presence keys share one hash tag and expire after their last entry", async () => {
  const server = await startRespServer();
  after(() => server.close());
  const bus = await createRedisBus({ urls: [server.url], namespace: "n:" });
  after(() => bus.close());
  await bus.presence.put("room {1}", "ada", "here", 5_000);
  const touched = server.log.filter(([name]) => ["ZADD", "HSET", "PEXPIRE"].includes(name!)).map((command) => command[1]);
  assert.deepEqual([...new Set(touched)], ["n:workspace.presence:{room {1}}:expires", "n:workspace.presence:{room {1}}:values"]);
  assert.ok(server.log.some(([name, , , mode]) => name === "PEXPIRE" && mode === "GT"), "a later entry lengthens the keys' life");
  assert.ok(server.log.some(([name]) => name === "MULTI") && server.log.some(([name]) => name === "EXEC"), "both keys change together");
});
