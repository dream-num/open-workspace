import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { createClient, EventStatus, EventType, PendingEventOrdering, ReceiptType, RelationType, SyncState } from "matrix-js-sdk";
import loglevel from "loglevel";
import { logger } from "matrix-js-sdk/lib/logger.js";
import { base as baseUrl, fixtureCredential } from "./http.mts";

loglevel.methodFactory = () => () => undefined;
logger.setLevel("silent");
const fixtures = randomBytes(5).toString("hex");
const password = randomBytes(16).toString("hex");
const accounts = { alice: "m1sdkalice" + fixtures, bob: "m1sdkbob" + fixtures };
const startup = { threadSupport: true, disablePresence: true, pollTimeout: 2000, initialSyncLimit: 100, pendingEventOrdering: PendingEventOrdering.Detached };
const clients = [];
const failures = [];
const message = (body, content = {}) => ({ msgtype: "m.text", body, ...content });

async function until(description, read) {
  const end = performance.now() + 12000;
  while (performance.now() < end) {
    const result = read();
    if (result) return result;
    await pause(30);
  }
  throw Error("Timed out waiting for " + description);
}

async function register(username) {
  const data = { username, password, initial_device_display_name: "M1 SDK probe" };
  const attempt = async (auth) => {
    const response = await fetch(baseUrl + "/_matrix/client/v3/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(auth ? { ...data, auth } : data),
      signal: AbortSignal.timeout(10000),
    });
    return { status: response.status, body: await response.json() };
  };
  let result = await attempt();
  for (let retries = 0; result.status === 401 && retries < 3; retries++) {
    const { flows, session, completed = [] } = result.body;
    const stage = flows?.flatMap(({ stages }) => stages).find((name) => !completed.includes(name));
    assert.ok(session && stage, "Registration must return an incomplete interactive-auth stage");
    const auth = { type: stage, session };
    if (stage === "m.login.registration_token") auth.token = fixtureCredential("M1_PROBE_REGISTRATION_TOKEN");
    else assert.equal(stage, "m.login.dummy", "Unsupported registration stage");
    result = await attempt(auth);
  }
  assert.equal(result.status, 200, "Register status " + result.status + " " + (result.body.errcode ?? ""));
  assert.equal(result.body.user_id, "@" + username + ":m1.test");
  return result.body;
}

function connect(auth, fetchFn) {
  assert.ok(auth.access_token);
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, getChild() { return this; } };
  const client = createClient({
    baseUrl,
    userId: auth.user_id,
    accessToken: auth.access_token,
    deviceId: auth.device_id,
    fetchFn,
    logger: quiet,
    timelineSupport: true,
  });
  clients.push(client);
  return client;
}

async function synced(client) {
  await client.startClient(startup);
  await until("SDK initial sync", () => [SyncState.Prepared, SyncState.Syncing].includes(client.getSyncState()));
}

async function probe(name, run) {
  try {
    const measurements = await run();
    console.log(JSON.stringify({ name, outcome: "pass", ...measurements }));
  } catch (error) {
    failures.push(name);
    console.error(JSON.stringify({ name, outcome: "fail", reason: error.message }));
  }
}

let offline = false;
let dropSendReply = false;
const sendTransactions = [];
async function aliceFetch(input, init) {
  const url = String(input);
  const send = init?.method === "PUT" && url.includes("/send/m.room.message/");
  if (send) sendTransactions.push(url.split("/").at(-1));
  if (offline) throw TypeError("Probe disconnected this transport");
  const reply = await fetch(input, init);
  if (send && dropSendReply && reply.ok) {
    dropSendReply = false;
    await reply.body?.cancel();
    throw TypeError("Probe dropped the response after the homeserver accepted the event");
  }
  return reply;
}

try {
  const aliceAuth = await register(accounts.alice);
  const bobAuth = await register(accounts.bob);
  const alice = connect(aliceAuth, aliceFetch);
  const bob = connect(bobAuth);
  await Promise.all([synced(alice), synced(bob)]);
  const { room_id: roomId } = await alice.createRoom({
    preset: "private_chat",
    name: "M1 SDK verification " + fixtures,
    invite: [bobAuth.user_id],
  });
  await until("real SDK invite", () => bob.getRoom(roomId)?.getMyMembership() === "invite");
  await bob.joinRoom(roomId);
  await until("SDK room join on both devices", () => alice.getRoom(roomId)?.getMember(bobAuth.user_id)?.membership === "join" && bob.getRoom(roomId)?.getMyMembership() === "join");

  const room = (client) => client.getRoom(roomId);
  const seen = (client, id) => until("SDK event " + id, () => room(client)?.findEventById(id));
  const send = async (client, text, thread) => {
    const content = message(text);
    const result = thread
      ? await client.sendEvent(roomId, thread, EventType.RoomMessage, content)
      : await client.sendEvent(roomId, EventType.RoomMessage, content);
    return result.event_id;
  };
  const threadRoot = await send(alice, "A thread root");
  await seen(bob, threadRoot);
  const replied = [];
  await probe("CAT-01 live thread exchange in order", async () => {
    const deliveryMs = [];
    for (const [sender, other, text] of [
      [bob, alice, "First reply"],
      [alice, bob, "Second reply"],
      [bob, alice, "Third reply"],
    ]) {
      const start = performance.now();
      const id = await send(sender, text, threadRoot);
      await seen(other, id);
      deliveryMs.push(Math.round(performance.now() - start));
      replied.push(id);
    }
    for (const client of [alice, bob]) {
      const thread = await until("SDK thread model", () => room(client).getThread(threadRoot));
      const ordered = thread.events.map((event) => event.getId()).filter((id) => replied.includes(id));
      assert.deepEqual(ordered, replied);
      const main = room(client).getLiveTimeline().getEvents().map((event) => event.getId());
      assert.ok(replied.every((id) => !main.includes(id)), "Thread replies belong in the thread model");
    }
    return { deliveryMs };
  });

  await probe("CAT-02 independent receipts on a fresh second SDK device", async () => {
    assert.equal(replied.length, 3);
    const earlier = await seen(alice, replied[0]);
    const mainId = await send(bob, "Main timeline after the thread");
    const main = await seen(alice, mainId);
    const oldThread = room(alice).getThread(threadRoot);
    assert.equal(oldThread.getEventReadUpTo(aliceAuth.user_id, true), null, "No explicit thread receipt before reading");
    await alice.sendReadReceipt(earlier, ReceiptType.Read);
    await alice.sendReadReceipt(main, ReceiptType.Read);

    const login = createClient({ baseUrl });
    const secondAuth = await login.loginWithPassword(accounts.alice, password);
    assert.notEqual(secondAuth.device_id, aliceAuth.device_id);
    const second = connect(secondAuth);
    await synced(second);
    await seen(second, mainId);
    await seen(second, replied[2]);
    const secondRoom = room(second);
    await until("main receipt on fresh SDK device", () => secondRoom.getReadReceiptForUserId(aliceAuth.user_id, true)?.eventId === mainId);
    const secondThread = await until("thread on fresh SDK device", () => secondRoom.getThread(threadRoot));
    await until("independent thread receipt on fresh SDK device", () => secondThread.getReadReceiptForUserId(aliceAuth.user_id, true)?.eventId === replied[0]);
    assert.equal(secondRoom.hasUserReadEvent(aliceAuth.user_id, mainId), true);
    assert.equal(secondRoom.hasUserReadEvent(aliceAuth.user_id, replied[2]), false, "Reading the main timeline cannot read the latest thread reply");
    const freshMainId = await send(bob, "A subsequent read receipt");
    const freshMain = await seen(alice, freshMainId);
    await seen(second, freshMainId);
    const begin = performance.now();
    await alice.sendReadReceipt(freshMain, ReceiptType.Read);
    await until("updated main receipt on second device", () => secondRoom.getReadReceiptForUserId(aliceAuth.user_id, true)?.eventId === freshMainId);
    return { liveReceiptPropagationMs: Math.round(performance.now() - begin) };
  });

  await probe("SDK mentions, edits, reactions and redactions", async () => {
    const mention = message("A message for the other member", { "m.mentions": { user_ids: [bobAuth.user_id] } });
    const { event_id: id } = await alice.sendEvent(roomId, EventType.RoomMessage, mention);
    const original = await seen(bob, id);
    assert.deepEqual(original.getWireContent()["m.mentions"], mention["m.mentions"]);

    const mentionPushActions = bob.getPushActionsForEvent(original, true);
    assert.equal(mentionPushActions?.notify, true);
    assert.equal(mentionPushActions?.tweaks?.highlight, true);

    const edited = "An edited message";
    await alice.sendEvent(roomId, EventType.RoomMessage, message("* " + edited, {
      "m.new_content": message(edited),
      "m.relates_to": { rel_type: RelationType.Replace, event_id: id },
    }));
    await until("replacement applied in Bob's SDK", () => original.getContent().body === edited);

    const { event_id: reactionId } = await bob.sendEvent(roomId, EventType.Reaction, {
      "m.relates_to": { rel_type: RelationType.Annotation, event_id: id, key: "ack" },
    });
    await until("reaction aggregated in Alice's SDK", () =>
      room(alice).relations.getChildEventsForEvent(id, RelationType.Annotation, EventType.Reaction)?.getRelations().some((item) => item.getId() === reactionId));
    await alice.redactEvent(roomId, id);
    await until("redaction applied in Bob's SDK", () => original.isRedacted());
    assert.equal(original.getContent().body, undefined);
    return { directMentionNotification: mentionPushActions.notify, directMentionHighlight: mentionPushActions.tweaks.highlight };
  });

  await probe("CAT-04 SDK offline pending event, catch-up and exactly-once retry", async () => {
    alice.stopClient();
    offline = true;
    const offlineText = "Offline message " + fixtures;
    const txn = "m1sdk-replay-" + fixtures;
    await assert.rejects(alice.sendEvent(roomId, EventType.RoomMessage, message(offlineText), txn), /fetch failed/i);
    const pending = room(alice).getPendingEvents().find((event) => event.getTxnId() === txn);
    assert.ok(pending);
    assert.equal(pending.status, EventStatus.NOT_SENT);
    const catchUpId = await send(bob, "Sent while the other transport was offline");

    offline = false;
    dropSendReply = true;
    await assert.rejects(alice.resendEvent(pending, room(alice)), /fetch failed/i);
    const findDelivered = () => room(bob).getLiveTimeline().getEvents().filter((event) => event.getContent().body === offlineText);
    const accepted = await until("peer receives the send whose response was lost", () => findDelivered()[0]);
    assert.equal(pending.status, EventStatus.NOT_SENT);
    const replay = await alice.resendEvent(pending, room(alice));
    assert.equal(replay.event_id, accepted.getId());
    assert.equal(sendTransactions.filter((id) => id === txn).length, 3);

    await synced(alice);
    await seen(alice, catchUpId);
    const after = await send(alice, "Sent after the retry");
    await seen(bob, after);
    assert.equal(findDelivered().length, 1);
    return { connectionFailures: 2, peerCopies: 1, transactionAttempts: 3 };
  });
} catch (error) {
  failures.push("fixture");
  console.error(JSON.stringify({ name: "fixture", outcome: "fail", reason: error.message }));
} finally {
  for (const client of clients) client.stopClient();
}
if (failures.length) process.exitCode = 1;

setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
