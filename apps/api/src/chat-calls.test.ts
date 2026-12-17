import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Calls from a conversation and their cards (R2; docs/requirements-rtc-meet.md: RTC-007, RTC-008, RTC-014, RTC-022,
 * RTC-025; Chat's part of RAT-03 and RAT-04), on both databases, with Chat, RTC and the Matrix stand-in of tests/support.
 */

const KEY = "chat-calls-test-key";
/** A call's card as chat.message.list gives it: the notice of its message. */
interface CallNotice { kind: "call"; by: string; call: string; mode: string; startedAt?: number; endedAt?: number; reason?: string }
interface ChatMessage { id: string; notice?: { kind: string } }

async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", code => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a conversation starts a call, its members join it, and one card follows its state (RAT-03, RAT-04, RTC-014, RTC-022, RTC-025)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const matrix = await homeserver(t);
  const { capability, person, database } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,files,drive,rtc,chat", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-chat-call-tests",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await person("ada", "owner"), grace = await person("grace", "member"), bob = await person("bob", "member"), mei = await person("mei", "member");
  const call = async (id: string, input: object, actor: Headers) => {
    const answer = await capability(id, input, actor);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  };
  const status = async (id: string, input: object, actor: Headers) => (await capability(id, input, actor)).status;
  const cards = async (conversation: string, actor: Headers) => ((await call("chat.message.list", { conversation }, actor)).messages as ChatMessage[])
    .filter(message => message.notice?.kind === "call").map(message => message.notice as CallNotice);
  /** Reads a call's card until the events that change it have arrived. */
  async function card(conversation: string, id: string, holds: (notice: CallNotice) => boolean, actor: Headers) {
    const end = Date.now() + 20_000;
    for (;;) {
      const found = (await cards(conversation, actor)).find(notice => notice.call === id);
      if (found && holds(found)) return found;
      assert.ok(Date.now() < end, "The card of " + id + ": " + JSON.stringify(found));
      await wait(50);
    }
  }
  const ringing = async (actor: Headers) => ((await call("rtc.call.ringing", {}, actor)).invitations as { call: string }[]).map(entry => entry.call);

  // A direct message says a call can be started, rings only the other person, and shows one card to both (RTC-007).
  const direct = await call("chat.conversation.create", { kind: "direct", people: ["grace"] }, bob);
  assert.deepEqual((await call("chat.conversation.get", { conversation: direct.id }, bob)).may.call, { allowed: true });
  await call("chat.preference.update", { conversation: direct.id, blocked: true }, grace);
  assert.equal(await status("chat.call.start", { conversation: direct.id }, bob), 403);
  assert.equal(await status("chat.call.start", { conversation: direct.id, huddle: true }, grace), 403);
  assert.deepEqual(await cards(direct.id, grace), []);
  await call("chat.preference.update", { conversation: direct.id, blocked: false }, grace);
  const first = await call("chat.call.start", { conversation: direct.id }, bob);
  assert.equal(first.call.mode, "direct");
  assert.deepEqual(first.call.origin, { type: "chat.conversation", id: direct.id });
  assert.deepEqual(await ringing(grace), [first.call.id]);
  assert.deepEqual(await ringing(ada), []);
  assert.deepEqual(await cards(direct.id, grace), [{ kind: "call", by: "bob", call: first.call.id, mode: "direct" }]);
  assert.equal((await call("chat.message.get", { conversation: direct.id, message: first.message }, bob)).notice.call, first.call.id);
  // Starting again while it rings answers the same call: nothing is posted twice (RAT-03).
  assert.equal((await call("chat.call.start", { conversation: direct.id }, grace)).call.id, first.call.id);
  assert.equal((await cards(direct.id, bob)).length, 1);
  // Nobody outside the conversation starts, reads or joins its call, an owner of the organization included (RTC-022).
  assert.equal(await status("chat.call.start", { conversation: direct.id }, ada), 404);
  assert.equal(await status("rtc.call.get", { call: first.call.id }, ada), 404);
  assert.equal(await status("rtc.call.join", { call: first.call.id }, ada), 404);
  // Declined: the invitation's state, and the card says so to both.
  assert.equal((await call("rtc.call.answer", { call: first.call.id, accept: false }, grace)).call.state, "ended");
  const declined = await card(direct.id, first.call.id, notice => notice.endedAt !== undefined, bob);
  assert.equal(declined.reason, "declined");
  assert.equal(declined.startedAt, undefined);
  // Cancelled by the caller before an answer: a second call, a second card, and no ringing left.
  const second = await call("chat.call.start", { conversation: direct.id }, bob);
  assert.notEqual(second.call.id, first.call.id);
  assert.equal((await call("rtc.call.leave", { call: second.call.id }, bob)).call.state, "ended");
  assert.equal((await card(direct.id, second.call.id, notice => notice.endedAt !== undefined, grace)).reason, "cancelled");
  assert.deepEqual(await ringing(grace), []);
  assert.deepEqual((await cards(direct.id, grace)).map(notice => notice.call), [first.call.id, second.call.id]);

  // A huddle in a direct message has no invitations. Membership alone grants access, even after leaving the room.
  const huddle = await call("chat.call.start", { conversation: direct.id, huddle: true }, bob);
  const active = async () => (await call("chat.conversation.get", { conversation: direct.id }, grace)).huddle;
  assert.deepEqual(await ringing(grace), []);
  assert.equal(await active(), huddle.call.id);
  assert.equal((await call("chat.call.start", { conversation: direct.id, huddle: true }, grace)).call.id, huddle.call.id);
  assert.equal(await status("rtc.call.join", { call: huddle.call.id }, ada), 404);
  await call("rtc.call.join", { call: huddle.call.id }, bob);
  assert.equal((await database.rtc.call("default", huddle.call.id))?.emptySince, undefined);
  await call("rtc.call.join", { call: huddle.call.id }, grace);
  await call("rtc.call.leave", { call: huddle.call.id }, grace);
  await call("rtc.call.join", { call: huddle.call.id }, grace);
  assert.equal((await card(direct.id, huddle.call.id, notice => !!notice.startedAt, grace)).mode, "huddle");
  await call("rtc.call.end", { call: huddle.call.id }, bob);
  await card(direct.id, huddle.call.id, notice => !!notice.endedAt, grace);
  assert.equal(await active(), undefined);

  // The starter navigates away before joining. Advance the stored deadline as in the invitation tests.
  const abandoned = await call("chat.call.start", { conversation: direct.id, huddle: true }, bob);
  const vacant = await database.rtc.call("default", abandoned.call.id);
  assert.ok(vacant?.emptySince);
  await database.rtc.putCall({ ...vacant, emptySince: Date.now() - 31_000 });
  await card(direct.id, abandoned.call.id, notice => notice.reason === "empty", grace);
  assert.equal(await active(), undefined);
  const resumed = await call("chat.call.start", { conversation: direct.id }, grace);
  assert.equal(resumed.call.mode, "direct");
  await call("rtc.call.answer", { call: resumed.call.id, accept: false }, bob);

  // A space: its members are rung, one declining leaves the call running, and the card shows it in progress (RTC-008, RAT-04).
  const space = await call("chat.conversation.create", { kind: "space", name: "Standup", people: ["grace", "bob"] }, ada);
  const group = await call("chat.call.start", { conversation: space.id }, ada);
  assert.equal(group.call.mode, "group");
  assert.equal(group.call.title, "Standup");
  assert.deepEqual(await ringing(grace), [group.call.id]);
  assert.deepEqual(await ringing(bob), [group.call.id]);
  assert.equal(await status("rtc.call.join", { call: group.call.id }, ada), 200);
  assert.equal(await status("rtc.call.answer", { call: group.call.id, accept: true }, grace), 200);
  const running = await card(space.id, group.call.id, notice => notice.startedAt !== undefined, bob);
  assert.equal(running.endedAt, undefined);
  assert.equal((await call("rtc.call.answer", { call: group.call.id, accept: false }, bob)).call.state !== "ended", true);
  assert.equal((await call("chat.call.start", { conversation: space.id }, grace)).call.id, group.call.id);
  // Being in the space makes nobody a host: Grace cannot end the call for everyone (RTC-022).
  assert.equal(await status("rtc.call.end", { call: group.call.id }, grace), 403);
  // Someone added to the space afterwards joins by being a member now, though nobody rang them.
  assert.equal(await status("rtc.call.join", { call: group.call.id }, mei), 404);
  await call("chat.member.add", { conversation: space.id, people: ["mei"] }, ada);
  assert.equal(await status("rtc.call.join", { call: group.call.id }, mei), 200);
  // Someone removed from the space is removed from its call (RTC-025).
  await call("chat.member.remove", { conversation: space.id, user: "grace" }, ada);
  const end = Date.now() + 20_000;
  while (await status("rtc.call.get", { call: group.call.id }, grace) !== 404) { assert.ok(Date.now() < end, "Grace is still in the call."); await wait(50); }
  assert.equal(await status("rtc.call.join", { call: group.call.id }, grace), 404);
  // Ended by its host: the card keeps the server's start and end (RTC-014).
  assert.equal((await call("rtc.call.end", { call: group.call.id }, ada)).call.state, "ended");
  const over = await card(space.id, group.call.id, notice => notice.endedAt !== undefined, bob);
  assert.equal(over.reason, "ended");
  assert.ok(over.startedAt !== undefined && over.endedAt! >= over.startedAt);
  assert.equal((await cards(space.id, bob)).length, 1);
});

test("without calls installed a conversation says so and offers no call (RAT-01)", async t => {
  const { capability, person } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,files,drive,chat", WORKSPACE_CHAT_MATRIX_URL: await homeserver(t), WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
  });
  const ada = await person("ada", "owner");
  await person("grace", "member");
  const direct = await capability("chat.conversation.create", { kind: "direct", people: ["grace"] }, ada);
  assert.equal(direct.status, 200, JSON.stringify(direct.body));
  assert.deepEqual(direct.body.may.call, { allowed: false, why: "noCalls", reason: "Calls are not installed here." });
  assert.equal((await capability("chat.call.start", { conversation: direct.body.id }, ada)).status, 404);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a partner may be directed only to a Chat space that the inviter can open (SET-022)`,
  { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const { person, capability, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,files,drive,chat", WORKSPACE_CHAT_MATRIX_URL: await homeserver(t), WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
    const ada = await person("ada", "owner");
    const bob = await person("bob", "admin");
    const open = async (kind: string, input: object) => {
      const answer = await capability("chat.conversation.create", { kind, ...input }, ada);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return { type: "chat.conversation", id: answer.body.id };
    };
    const space = await open("space", { name: "Release", people: [] });
    const direct = await open("direct", { people: ["bob"] });
    const invite = (destination: typeof space, who: Headers) => capability("organization.invitation.create", { email: "partner@example.com", destination }, who);
    assert.equal((await invite(direct, ada)).status, 404);
    assert.equal((await invite(space, bob)).status, 404);
    assert.equal((await invite(space, ada)).status, 200);
    const [pending] = await database.organization.invitationsFor("partner@example.com", Date.now());
    assert.deepEqual(pending.destination, space);
    assert.equal((await capability("chat.conversation.get", { conversation: space.id }, bob)).status, 404);
  });
