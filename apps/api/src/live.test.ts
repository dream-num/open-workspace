import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import { accountsServer, type Headers } from "./testing.ts";
import type { AttachLive } from "./live.ts";
import { nativeCommands, nativeLive } from "./testing-native-live.ts";

/*
 * The live channel through the server as it is put together (K2): a change one person makes reaches another's
 * connection at once, filtered by what they may read; a connection that reconnects resumes; and every refusal is a
 * message after the upgrade.
 */

async function listening(context: TestContext, variables: Record<string, string> = {}, wrap?: (open: AttachLive) => AttachLive) {
  let attach: AttachLive | undefined;
  const workspace = await accountsServer(context, variables, undefined, { liveTransport: open => { attach = open; } });
  await workspace.server.app.listen({ port: 0, host: "127.0.0.1" });
  if (process.env.CHAT_LOAD_NATIVE) {
    const gateway = await nativeLive(process.env.CHAT_LOAD_NATIVE, wrap ? wrap(attach!) : attach!);
    context.after(() => gateway.close());
    return { ...workspace, url: gateway.address.replace("http:", "ws:") + LIVE_ROUTE };
  }
  const { port } = workspace.server.app.server.address() as AddressInfo;
  return { ...workspace, url: `ws://127.0.0.1:${port}${LIVE_ROUTE}` };
}

/** A client of the channel: what it was sent, and how it ended. */
async function client(context: TestContext, url: string, headers: Headers) {
  const socket = new WebSocket(url, { protocols: [LIVE_PROTOCOL], headers });
  const received: LiveServerMessage[] = [];
  const waiting: (() => void)[] = [];
  socket.onmessage = (message) => {
    received.push(JSON.parse(String(message.data)));
    waiting.splice(0).forEach((wake) => wake());
  };
  const closed = new Promise<{ code: number; reason: string }>((resolve) => { socket.onclose = (event) => resolve({ code: event.code, reason: event.reason }); });
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The live channel did not open.")); });
  context.after(() => socket.close());
  return {
    socket, received, closed,
    events: () => received.filter((message) => message.type === "event").map((message) => (message as { event: EventEnvelope }).event),
    say: (message: object) => socket.send(JSON.stringify(message)),
    /** Waits until `ready` holds of what was received, or fails after `ms`. */
    async until(ready: (received: LiveServerMessage[]) => boolean, ms = 2000) {
      const end = Date.now() + ms;
      while (!ready(received)) {
        if (Date.now() > end) assert.fail(`Not received within ${ms} ms: ${JSON.stringify(received)}`);
        await new Promise<void>((resolve) => { waiting.push(resolve); setTimeout(resolve, 50); });
      }
    },
  };
}

const named = (event: EventEnvelope) => `${event.type} ${event.subject}`;

test("RT1: a focused Chat device receives authorized text without changing the event or another device", async t => {
  const { url, capability, person } = await listening(t, { WORKSPACE_TESTING: "1" });
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const room = await capability("chat.conversation.create", { kind: "space", name: "Live", people: ["grace"] }, ada);
  assert.equal(room.status, 200);
  const conversation = room.body.id;
  const opened = await capability("chat.message.list", { conversation }, grace);
  assert.equal(opened.status, 200);
  const after = opened.body.messages.at(-1)?.position ?? 0;
  const foreground = await client(t, url, grace);
  const other = await client(t, url, grace);
  const type = "chat.message.created";
  for (const device of [foreground, other]) {
    device.say({ type: "subscribe", types: [type] });
    if (device === foreground) device.say({ type: "focus", view: { type, subject: conversation, after } });
    // An invalid test frame gives a barrier on the same ordered connection.
    device.say({ type: "invalid" });
    await device.until(frames => frames.some(frame => frame.type === "error"));
    assert.equal(device.received.length, 1);
  }
  const post = await capability("chat.message.send", { conversation, text: "Private device view" }, ada);
  assert.equal(post.status, 200);
  for (const device of [foreground, other]) await device.until(frames => frames.some(frame => frame.type === "event"));
  const frame = foreground.received.find(f => f.type === "event");
  const plain = other.received.find(f => f.type === "event");
  assert.ok(frame && plain);
  assert.deepEqual(frame.event, plain.event);
  assert.equal(plain.view, undefined);
  assert.ok(!JSON.stringify(frame.event).includes("Private device view"));
  const view = frame.view as { after: number; message: { id: string; text: string }; activity: { unread: number } };
  assert.equal(view.after, after);
  assert.equal(view.message.id, post.body.id);
  assert.equal(view.message.text, "Private device view");
  assert.equal(view.activity.unread, 1);
});

test("RT1: creating a busy room does not evict a subscriber to another room", async t => {
  const { url, capability, person } = await listening(t);
  const owner = await person("creator", "owner");
  const observer = await person("observer", "member");
  const room = await capability("chat.conversation.create", { kind: "space", name: "Original", people: ["observer"] }, owner);
  assert.equal(room.status, 200);
  const people = Array.from({ length: 80 }, (_, i) => "joiner-" + i);
  for (const id of people) await person(id, "member");
  const device = await client(t, url, observer);
  device.say({ type: "subscribe", types: ["chat.*"] });
  device.say({ type: "invalid" });
  await device.until(frames => frames.some(frame => frame.type === "error"));
  const other = await capability("chat.conversation.create", { kind: "space", name: "Unrelated", people }, owner);
  assert.equal(other.status, 200);
  const sent = await capability("chat.message.send", { conversation: room.body.id, text: "Still here" }, owner);
  assert.equal(sent.status, 200);
  await device.until(frames => frames.some(frame => frame.type === "event" && frame.event.type === "chat.message.created"));
  assert.ok(!device.received.some(frame => frame.type === "reset"));
  assert.ok(!device.events().some(event => event.subject === other.body.id));
  assert.equal(device.events().find(event => event.type === "chat.message.created")?.subject, room.body.id);
});

test("a change one person makes reaches another's connection within a second, and one they may not read never does (EVT-01, AUTH-09)", async (context) => {
  const { url, call, capability, person } = await listening(context);
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const make = async (name: string) => (await call("POST", "/workspace-api/files", { kind: "doc", name, parentId: null }, ada)).body.id as string;
  const shared = await make("Plans");
  const secret = await make("Diary");
  assert.equal((await capability("drive.access.grant", { id: shared, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);

  const live = await client(context, url, grace);
  assert.equal(live.socket.protocol, LIVE_PROTOCOL);
  live.say({ type: "subscribe", types: ["files.file.*"] });
  // The subscription is read before the changes below are made: a message on the connection is read in order.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = Date.now();
  assert.equal((await capability("drive.file.update", { id: secret, name: "Dear diary" }, ada)).status, 200);
  assert.equal((await capability("drive.file.update", { id: shared, name: "Plans for 2027" }, ada)).status, 200);
  await live.until((received) => received.length > 0, 1000);
  assert.ok(Date.now() - started < 1000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(live.events().map(named), [`files.file.changed ${shared}`], "Grace is sent the change of the file shared with her, and nothing of the other");
  assert.deepEqual(live.events()[0].data, { id: shared, kind: "doc", fields: ["name"] });
});

test("RT1: a full room shares pipe capacity and sustained pressure still stops new approvals", async () => {
  const writes: Buffer[] = [];
  let resume!: () => void;
  let ended = false;
  const commands = nativeCommands({
    write(chunk, done) { writes.push(chunk); resume = done; },
    end(done) { ended = true; done(); },
  });
  // Hold the first OS write. Ten 1,000-device batches fit, another room must wait.
  for (let i = 0; i < 10; i++) assert.equal(commands.write(Buffer.alloc(23_000, i)), true);
  assert.equal(writes.length, 1);
  assert.equal(commands.write(Buffer.alloc(40_000, 10)), false);
  assert.equal(commands.writableNeedDrain, true);
  const drained = once(commands, "drain");
  resume();
  assert.equal(writes.length, 2);
  resume();
  await drained;
  const output = Buffer.concat(writes);
  assert.equal(output.length, 270_000);
  for (let i = 0; i <= 10; i++) assert.equal(output[i * 23_000], i);
  assert.equal(commands.writableNeedDrain, false);
  commands.end();
  assert.equal(ended, true);
});

test("RT1: a native probe waits for the hub barrier and never echoes invalid input", {
  skip: !process.env.CHAT_LOAD_NATIVE, timeout: 30_000,
}, async context => {
  const forwarded: number[] = [];
  const { url, person } = await listening(context, {}, open => async (...args) => {
    const connection = await open(...args);
    if (!connection) return;
    return { ...connection, receive(text) {
      const message = JSON.parse(text);
      if (message.type === "ping") forwarded.push(message.sequence);
      connection.receive(text);
    } };
  });
  const live = await client(context, url, await person("ada", "member"));
  for (const sequence of [0, 1]) {
    live.say({ type: "ping", sequence });
    await live.until(messages => messages.some(message => message.type === "pong" && message.sequence === sequence));
  }
  live.say({ type: "ping", sequence: -1 });
  await live.until(messages => messages.some(message => message.type === "error"));
  assert.deepEqual(forwarded, [0, -1]);
  assert.deepEqual(live.received.filter(message => message.type === "pong").map(message => message.sequence), [0, 1]);
});

test("RT1: a native socket refuses a stale frame before the first byte and accepts a fresh retry", {
  skip: !process.env.CHAT_LOAD_NATIVE, timeout: 30_000,
}, async context => {
  const outcomes: string[] = [];
  let confirm!: () => void;
  const confirmed = new Promise<void>(resolve => { confirm = resolve; });
  const { url, call, capability, person } = await listening(context, {}, open => (request, peer, accept, closed) => {
    const queue = peer.queued!;
    return open(request, { ...peer, queued: {
      ...queue,
      async sendApproved(text, expires) {
        const outcome = await queue.sendApproved(text, outcomes.length ? expires : Date.now() - 1);
        assert.ok(outcome);
        outcomes.push(outcome);
        if (outcomes.length === 3) confirm();
        return outcome;
      },
    } }, accept, closed);
  });
  const ada = await person("ada", "member");
  const id = (await call("POST", "/workspace-api/files", { kind: "doc", name: "Notes", parentId: null }, ada)).body.id;
  const live = await client(context, url, ada);
  live.say({ type: "subscribe", types: ["files.file.*"] });
  live.say({});
  await live.until(messages => messages.some(message => message.type === "error"));
  for (const name of ["First", "Next"]) {
    await capability("drive.file.update", { id, name }, ada);
    await live.until(() => live.events().length === (name === "First" ? 1 : 2));
  }
  await confirmed;
  assert.equal(new Set(live.events().map(event => event.id)).size, 2);
  assert.deepEqual(outcomes, ["expired", "written", "written"]);
});

test("a connection that reconnects after the last event it received is sent what it missed, once, and then what comes next", async (context) => {
  const { url, call, capability, person } = await listening(context);
  const ada = await person("ada", "member");
  const file = (await call("POST", "/workspace-api/files", { kind: "doc", name: "Notes", parentId: null }, ada)).body.id as string;
  const first = await client(context, url, ada);
  first.say({ type: "subscribe", types: ["files.file.*"] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await capability("drive.file.update", { id: file, name: "Notes 1" }, ada);
  await first.until((received) => received.length === 1);
  const last = first.events()[0].id;
  first.socket.close();
  await first.closed;

  // While it is away, two changes.
  await capability("drive.file.update", { id: file, name: "Notes 2" }, ada);
  await capability("drive.file.update", { id: file, starred: true, name: "Notes 3" }, ada);
  const again = await client(context, url, ada);
  again.say({ type: "subscribe", types: ["files.file.*"], after: last });
  await again.until((received) => received.length === 2);
  await capability("drive.file.update", { id: file, name: "Notes 4" }, ada);
  await again.until((received) => received.length === 3);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const ids = again.events().map((event) => event.id);
  assert.equal(new Set(ids).size, 3, "nothing is sent twice");
  assert.ok(!ids.includes(last), "what it had received is not sent again");

  // From an event the workspace does not keep, it is told to reload.
  const lost = await client(context, url, ada);
  lost.say({ type: "subscribe", types: ["files.file.*"], after: "an-event-it-never-kept" });
  await lost.until((received) => received.some((message) => message.type === "reset"));
});

test("every refusal comes after the upgrade, as a message, and the connection is closed", async (context) => {
  const { url, person, server } = await listening(context);
  const ada = await person("ada", "member");
  const refused = async (headers: Headers) => {
    const live = await client(context, url, headers);
    const { code } = await live.closed;
    return [code, live.received.map((message) => message.type === "error" ? message.code : message.type)];
  };
  assert.deepEqual(await refused({}), [1008, ["unauthenticated"]]);
  assert.deepEqual(await refused({ cookie: ada.cookie, origin: "https://elsewhere.example" }), [1008, ["forbidden"]]);
  // A plain request is told to upgrade.
  const plain = await server.app.inject({ method: "GET", url: LIVE_ROUTE });
  assert.equal(plain.statusCode, 426);
});

test("an app with a token opens the channel for the person who allowed it", async (context) => {
  const { url, call, capability, person, app } = await listening(context);
  const ada = await person("ada", "member");
  const { headers } = await app("Phone", ada, "read");
  const file = (await call("POST", "/workspace-api/files", { kind: "doc", name: "Shopping", parentId: null }, ada)).body.id as string;
  const live = await client(context, url, headers);
  live.say({ type: "subscribe", types: ["files.*"] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await capability("drive.file.update", { id: file, name: "Shopping list" }, ada);
  await live.until((received) => received.length === 1);
  assert.deepEqual(live.events().map(named), [`files.file.changed ${file}`]);
});

test("a member who is suspended is cut off within 5 seconds (AUTH-08)", async (context) => {
  const { url, person, database } = await listening(context);
  const grace = await person("grace", "member");
  const live = await client(context, url, grace);
  live.say({ type: "subscribe", types: ["*"] });
  const started = Date.now();
  await database.organization.putMember("default", "grace", "member", "suspended", "test", Date.now());
  const { code } = await live.closed;
  assert.ok(Date.now() - started < 5000);
  assert.equal(code, 1008);
  assert.deepEqual(live.received.map((message) => message.type === "error" && message.code), ["forbidden"]);
});

test("private agent conversation changes reach only the employee, including when an organization administrator is listening", async (context) => {
  const { url, capability, person, database } = await listening(context, { WORKSPACE_MODULES: "organization,authorization,models,copilot" });
  const employee = await person("grace", "member");
  const administrator = await person("ada", "owner");
  const ownerChannel = await client(context, url, employee);
  const adminChannel = await client(context, url, administrator);
  const change = "copilot.agent.conversation.changed";
  const profile = "copilot.agent.changed";
  for (const channel of [ownerChannel, adminChannel]) channel.say({ type: "subscribe", types: [change, profile] });
  const grace = (await capability("copilot.agent.get", {}, employee)).body.id;
  const ada = (await capability("copilot.agent.get", {}, administrator)).body.id;
  const configure = (who: Headers) => capability("copilot.agent.call.configure", { enabled: true, onProposal: true, expectedVersion: 0 }, who);
  assert.equal((await configure(employee)).status, 200);
  await ownerChannel.until(() => ownerChannel.events().some(event => event.type === change));
  assert.equal((await configure(administrator)).status, 200);
  await adminChannel.until(() => adminChannel.events().some(event => event.type === change));
  assert.deepEqual(ownerChannel.events().map(event => [event.subject, event.data]), [[grace, { agent: grace }]]);
  assert.deepEqual(adminChannel.events().map(event => [event.subject, event.data]), [[ada, { agent: ada }]]);
  const rename = async (who: Headers, current: { name: string; version: number }) => {
    const name = current.name + " Two";
    const changed = await capability("copilot.agent.update", { name, expectedVersion: current.version }, who);
    assert.deepEqual([changed.status, changed.body.name, changed.body.version], [200, name, current.version + 1]);
  };
  const before = (await capability("copilot.agent.get", {}, employee)).body;
  const same = await capability("copilot.agent.update", { name: before.name, expectedVersion: before.version }, employee);
  assert.deepEqual([same.status, same.body.version], [200, before.version]);
  assert.deepEqual(await database.work.outbox.list({ workspace: "default", type: profile, limit: 10 }), []);
  await rename(employee, before);
  await ownerChannel.until(() => ownerChannel.events().some(event => event.type === profile));
  await rename(administrator, (await capability("copilot.agent.get", {}, administrator)).body);
  await adminChannel.until(() => adminChannel.events().some(event => event.type === profile));
  assert.deepEqual(ownerChannel.events().filter(event => event.type === profile).map(event => event.subject), [grace]);
  assert.deepEqual(adminChannel.events().filter(event => event.type === profile).map(event => event.subject), [ada]);
});
