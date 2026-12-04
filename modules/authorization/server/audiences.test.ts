import assert from "node:assert/strict";
import { test } from "node:test";
import { audienceStill, audienceVerdictSchema, readableByAll, type Audience, type AudiencePrincipal } from "@open-workspace/core/audience";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Placement } from "@open-workspace/server-core/authorization";
import { createAudiences, type AudienceLimits } from "./audiences.ts";
import { memoryAccess } from "./memory.ts";
import { createAuthorization } from "./service.ts";

/*
 * Audience safety on the port (AX2; AGH-010 to AGH-012; HAT-05 to HAT-07), with stand-in places: a call whose
 * participants a test admits and removes, and a space whose members each read from a position. The authorization
 * service is the real one over grants in memory; files are placed as Drive places them.
 */

const WORKSPACE = "acme";
const file = (id: string): ResourceRef => ({ workspace: WORKSPACE, type: "drive.file", id });
const message = (id: string): ResourceRef => ({ workspace: WORKSPACE, type: "chat.message", id });
const call = (id = "standup"): ResourceRef => ({ workspace: WORKSPACE, type: "rtc.call", id });
const space = (id = "launch"): ResourceRef => ({ workspace: WORKSPACE, type: "chat.conversation", id });
const as = (id: string, role: WorkspaceRole = "member"): ExecutionContext => ({ workspace: WORKSPACE, role, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" });

async function setup(limits: Partial<AudienceLimits> = {}) {
  // Ada owns three files. The figures are hers alone until she shares them.
  const files = new Map<string, Placement>([["figures", { owner: "ada", parents: [] }], ["agenda", { owner: "ada", parents: [] }], ["vault", { owner: "ada", parents: ["safe"] }], ["safe", { owner: "ada", parents: [] }]]);
  const roles = new Map<string, WorkspaceRole>([["ada", "owner"], ["bob", "member"], ["mei", "member"], ["gus", "guest"]]);
  const authorization = createAuthorization({
    repository: memoryAccess(), groupsOf: async () => [], isMember: async (_workspace, user) => roles.has(user),
    policy: async () => ({ floors: {}, shareWithMembers: true }),
  });
  authorization.register({ type: "drive.file", async resolve(_workspace, ids) { return new Map(ids.filter((id) => files.has(id)).map((id) => [id, files.get(id)!])); } });
  let clock = 1_000_000;
  /** How often one person was asked about one kind, to count what a check costs. */
  const asked: string[] = [];
  const listeners: ((event: EventEnvelope) => void)[] = [];
  /** Run after a person's reading was decided and before the check goes on: where a test makes a change mid-check. */
  const hooks: { afterRead?: (person: string) => Promise<void> } = {};
  const resumed: ((since: number) => void)[] = [];
  const audiences = createAudiences({
    authorization: {
      resolves: authorization.resolves, placementsOf: authorization.placementsOf,
      async readableAmong(context, type, ids) {
        asked.push(`${context.actor.id}:${type}:${ids.length}`);
        const found = await authorization.readableAmong(context, type, ids);
        await hooks.afterRead?.(context.actor.id);
        return found;
      },
      protectedAmong: async (_workspace, _type, placements) => new Set([...placements].filter(([, placement]) => placement.parents.includes("safe")).map(([id]) => id)),
    },
    roles: async (_workspace, users) => new Map(users.filter((user) => roles.has(user)).map((user) => [user, roles.get(user)!])),
    limits: async () => ({ candidates: 40, seconds: 5, principals: 500, ...limits }), now: () => clock,
    listen: (listener) => { listeners.push(listener); return () => undefined; },
    missed: (listener) => { resumed.push(listener); return () => undefined; },
  });

  // The stand-in call: whoever a test admitted, people only. Its own revision counts joins and leaves.
  const admitted = new Map<string, AudiencePrincipal[]>([["standup", []]]);
  let joins = 0;
  audiences.register({ place: "rtc.call", async present(workspace, place) {
    const people = admitted.get(place);
    return people && { workspace, place: { type: "rtc.call", id: place }, revision: String(joins), principals: [...people] };
  } });
  // The stand-in space: its members, each from the position they may read from, and its messages by position.
  const members = new Map<string, { role: WorkspaceRole; from: number }>();
  const positions = new Map<string, number>([["m1", 1], ["m2", 2], ["m9", 9]]);
  audiences.register({ place: "chat.conversation", async present(workspace, place) {
    if (place !== "launch") return undefined;
    return { workspace, place: { type: "chat.conversation", id: place }, revision: "members", principals: [...members].map(([id, member]) => ({ id, role: member.role })) };
  } });
  // Chat's reader, as the module that owns messages answers: a member reads from their first position on.
  audiences.registerReader({ type: "chat.message", async reads(context, resources) {
    asked.push(`${context.actor.id}:chat.message:${resources.length}`);
    const member = members.get(context.actor.id);
    return resources.map((resource) => Boolean(member && positions.has(resource.id) && positions.get(resource.id)! >= member.from));
  } });
  return {
    authorization, audiences, asked, files, roles, members, hooks,
    join(person: string, role: WorkspaceRole = roles.get(person) ?? "member") { admitted.get("standup")!.push({ id: person, role }); joins++; },
    leave(person: string) { admitted.set("standup", admitted.get("standup")!.filter((entry) => entry.id !== person)); joins++; },
    pass(ms: number) { clock += ms; },
    /** An event published in this process, as the events port tells its listeners. */
    heard(type: string, workspace = WORKSPACE) { for (const listener of listeners) listener({ type, workspace } as EventEnvelope); },
    /** The bus came back after being down: events of other machines may not have been heard. */
    resumed() { for (const listener of resumed) listener(0); },
    async now(place: ResourceRef) { const audience = await audiences.of(place); assert.ok(audience); return audience; },
  };
}

test("a source one person present may not read is not readable, and the verdict never says who (AGH-010, HAT-05)", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "user", id: "bob" }, "viewer");
  await world.authorization.grant(as("ada", "owner"), file("agenda"), { kind: "user", id: "bob" }, "viewer");
  await world.authorization.grant(as("ada", "owner"), file("agenda"), { kind: "user", id: "gus" }, "viewer");
  world.join("ada"); world.join("bob"); world.join("gus");
  const audience = await world.now(call());
  assert.deepEqual(audience.principals, [{ id: "ada", role: "owner" }, { id: "bob", role: "member" }, { id: "gus", role: "guest" }]);

  // Bob asks for a figure that is only in a file the guest may not read: the file is no source here.
  const verdicts = await world.audiences.readable(audience, [file("figures"), file("agenda")]);
  assert.deepEqual(verdicts, [{ resource: file("figures"), readable: false, reason: "unreadable" }, { resource: file("agenda"), readable: true }]);
  assert.deepEqual(readableByAll(verdicts), [file("agenda")]);
  // Nothing in the answer names a person, and it has no field that could: the schema allows three.
  const said = JSON.stringify(verdicts);
  for (const person of ["ada", "bob", "gus", "guest", "owner", "member"]) assert.equal(said.includes(`"${person}"`), false, person);
  assert.deepEqual(Object.keys(audienceVerdictSchema.properties), ["resource", "readable", "reason"]);
  assert.equal(audienceVerdictSchema.additionalProperties, false);
  // The same refusal whoever it is that cannot read: a member without access reads as the guest did.
  await world.authorization.revoke(as("ada", "owner"), file("figures"), { kind: "user", id: "bob" });
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "user", id: "gus" }, "viewer");
  world.pass(6_000);
  assert.deepEqual(await world.audiences.readable(await world.now(call()), [file("figures")]), [verdicts[0]]);
});

test("once the person who could not read has left, the source is readable for who is present then (AGH-011, HAT-06)", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "user", id: "bob" }, "viewer");
  world.join("ada"); world.join("bob"); world.join("gus");
  const before = await world.now(call());
  const refused = await world.audiences.readable(before, [file("figures")]);
  assert.equal(refused[0].readable, false);

  // Gus leaves and Bob asks again, at once: the audience is another, so nothing found for the earlier one is used.
  world.leave("gus");
  const after = await world.now(call());
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual(after.principals.map((principal) => principal.id), ["ada", "bob"]);
  assert.deepEqual(await world.audiences.readable(after, [file("figures")]), [{ resource: file("figures"), readable: true }]);
  // The earlier answer does not stand for the new audience, and the earlier audience still answers as it was.
  assert.equal(audienceStill({ revision: before.revision, verdicts: refused }, after), false);
  assert.equal((await world.audiences.readable(before, [file("figures")]))[0].readable, false);
});

test("someone who joins between the first check and the answer changes the audience, and the second check sees it (AGH-011)", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "user", id: "bob" }, "viewer");
  world.join("ada"); world.join("bob");
  const chosen = await world.now(call());
  const first = await world.audiences.readable(chosen, [file("figures")]);
  assert.equal(first[0].readable, true);

  // The guest is admitted while the answer is being made. Immediately before speaking, who is present is read again.
  world.join("gus");
  const speaking = await world.now(call());
  assert.equal(audienceStill({ revision: chosen.revision, verdicts: first }, speaking), false);
  assert.deepEqual(await world.audiences.readable(speaking, [file("figures")]), [{ resource: file("figures"), readable: false, reason: "unreadable" }]);

  // A place's module that forgot to change its own revision changes nothing: the revision is made from the people.
  const lazy = createAudiences({ authorization: { resolves: () => false, placementsOf: async () => undefined, readableAmong: async () => undefined } });
  const people: AudiencePrincipal[] = [{ id: "ada", role: "owner" }];
  lazy.register({ place: "rtc.call", present: async (workspace, place) => ({ workspace, place: { type: "rtc.call", id: place }, revision: "same", principals: [...people] }) });
  const one = await lazy.of(call());
  people.push({ id: "gus", role: "guest" });
  const two = await lazy.of(call());
  assert.notEqual(one!.revision, two!.revision);
  // And a person whose role changed is another audience: a member made a guest reads less.
  people[0] = { id: "ada", role: "guest" };
  assert.notEqual((await lazy.of(call()))!.revision, two!.revision);
});

test("a message counts only where every current member may read it: one added without earlier history keeps earlier messages out (AGH-010, HAT-07)", async () => {
  const world = await setup();
  world.members.set("ada", { role: "owner", from: 0 });
  world.members.set("bob", { role: "member", from: 0 });
  // Mei was added without earlier history: she reads from position 5 on.
  world.members.set("mei", { role: "member", from: 5 });
  // One of the space's sources is a file Mei cannot open.
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "user", id: "bob" }, "viewer");
  const audience = await world.now(space());
  const digest = [message("m1"), message("m2"), message("m9"), file("figures")];
  const verdicts = await world.audiences.readable(audience, digest);
  // The digest uses only the message every current member may read; the file is not used.
  assert.deepEqual(readableByAll(verdicts), [message("m9")]);
  assert.deepEqual(verdicts.map((verdict) => verdict.reason), ["unreadable", "unreadable", undefined, "unreadable"]);
  // Once Mei has left the space, the earlier messages and the file count again.
  world.members.delete("mei");
  assert.deepEqual(readableByAll(await world.audiences.readable(await world.now(space()), digest)), digest);
});

test("what is gone, protected, of another organization or of a kind nobody decides is not readable, each by its kind of reason", async () => {
  const world = await setup();
  world.join("ada");
  const audience = await world.now(call());
  const elsewhere: ResourceRef = { workspace: "other", type: "drive.file", id: "figures" };
  const mounted: ResourceRef = { ...file("figures"), source: { connection: "nextcloud", id: "9" } };
  const verdicts = await world.audiences.readable(audience, [file("figures"), file("deleted"), file("vault"), { workspace: WORKSPACE, type: "mail.message", id: "m" }, elsewhere, mounted]);
  assert.deepEqual(verdicts.map((verdict) => [verdict.readable, verdict.reason]),
    [[true, undefined], [false, "gone"], [false, "protected"], [false, "unreadable"], [false, "unreadable"], [false, "gone"]]);
  // A protected file is not asked about person by person: it opens only in an approved browser, which a room is not.
  assert.deepEqual(world.asked, ["ada:drive.file:3"]);

  // Nobody present: there is nobody to answer for. A place nobody answers for, or that is gone, has no audience.
  world.leave("ada");
  assert.deepEqual((await world.audiences.readable(await world.now(call()), [file("figures")])).map((verdict) => verdict.reason), ["empty"]);
  assert.equal(await world.audiences.of(call("ended")), undefined);
  assert.equal(await world.audiences.of({ workspace: WORKSPACE, type: "meet.meeting", id: "standup" }), undefined);
  assert.equal(await world.audiences.of({ ...call(), source: { connection: "zoom", id: "1" } }), undefined);
});

test("where a module registered a reader for a kind this service places, the placement says what is gone or protected and the reader answers for each person", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "members" }, "viewer");
  await world.authorization.grant(as("ada", "owner"), file("agenda"), { kind: "members" }, "viewer");
  // Drive's reader, as the module that owns files answers: what the person reaches, of a file that is not in the trash.
  const trashed = new Set(["agenda"]);
  const read: string[] = [];
  world.audiences.registerReader({ type: "drive.file", async reads(context, resources) {
    read.push(`${context.actor.id}:${resources.map((resource) => resource.id)}`);
    const reached = await world.authorization.readableAmong(context, "drive.file", resources.map((resource) => resource.id));
    return resources.map((resource) => Boolean(reached?.readable.has(resource.id)) && !trashed.has(resource.id));
  } });
  world.join("ada"); world.join("bob");
  const verdicts = await world.audiences.readable(await world.now(call()), [file("figures"), file("agenda"), file("deleted"), file("vault")]);
  assert.deepEqual(verdicts.map((verdict) => [verdict.readable, verdict.reason]), [[true, undefined], [false, "unreadable"], [false, "gone"], [false, "protected"]]);
  // The reader is asked only about what is there and not protected, and no further once someone could not read.
  assert.deepEqual(read, ["ada:figures,agenda", "bob:figures"]);
});

test("someone present who is no member now, a reader that refuses and more people than the bound leave nothing readable", async () => {
  const world = await setup({ principals: 3 });
  world.join("ada");
  // The place's module still lists someone the organization removed: for them nothing is readable.
  world.join("stranger", "member");
  assert.deepEqual(await world.audiences.readable(await world.now(call()), [file("figures")]), [{ resource: file("figures"), readable: false, reason: "unreadable" }]);
  assert.deepEqual(world.asked, []);
  world.leave("stranger");
  // The role checked with is the organization's now, not the one the place's module remembered: a guest named a member is a guest.
  world.join("gus", "member");
  assert.deepEqual((await world.now(call())).principals, [{ id: "ada", role: "owner" }, { id: "gus", role: "guest" }]);

  // Above the bound on people the agent uses no source, and nobody is asked.
  world.leave("gus");
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "members" }, "viewer");
  world.join("bob"); world.join("mei");
  assert.equal((await world.audiences.readable(await world.now(call()), [file("figures")]))[0].readable, true);
  world.roles.set("lin", "member");
  world.join("lin");
  const asked = world.asked.length;
  assert.deepEqual(await world.audiences.readable(await world.now(call()), [file("figures")]), [{ resource: file("figures"), readable: false, reason: "unreadable" }]);
  assert.equal(world.asked.length, asked);

  // A reader that refuses answers no for that person; one that fails is a fault, and nothing is answered as readable.
  const failing = createAudiences({ authorization: { resolves: () => false, placementsOf: async () => undefined, readableAmong: async () => undefined } });
  failing.register({ place: "rtc.call", present: async (workspace, place) => ({ workspace, place: { type: "rtc.call", id: place }, revision: "1", principals: [{ id: "ada", role: "owner" }] }) });
  let fault: Error = new WorkspaceError("forbidden", "Chat is turned off.");
  failing.registerReader({ type: "chat.message", reads: async () => { throw fault; } });
  assert.deepEqual(await failing.readable((await failing.of(call()))!, [message("m1")]), [{ resource: message("m1"), readable: false, reason: "unreadable" }]);
  fault = new Error("The message server is out of reach.");
  await assert.rejects(failing.readable((await failing.of(call()))!, [message("m2")]), /out of reach/);
  failing.registerReader({ type: "chat.voice", reads: async () => [] });
  await assert.rejects(failing.readable((await failing.of(call()))!, [{ workspace: WORKSPACE, type: "chat.voice", id: "v" }]), /answered for 0 of 1/);
  assert.throws(() => failing.registerReader({ type: "chat.message", reads: async () => [] }), /Two modules/);
  assert.throws(() => failing.register({ place: "rtc.call", present: async () => undefined }), /Two modules/);
});

test("a held audience is answered only for the people present now, read again for every check (AGH-011)", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "user", id: "bob" }, "viewer");
  world.join("ada"); world.join("bob");
  const audience = await world.now(call());
  assert.equal((await world.audiences.readable(audience, [file("figures")]))[0].readable, true);
  // A guest is admitted after the audience was read and before it is checked for, within the reuse time: nothing is
  // readable for the audience held, whatever was found for it a moment ago.
  world.pass(100);
  world.join("gus");
  assert.deepEqual(await world.audiences.readable(audience, [file("figures"), file("agenda")]),
    [{ resource: file("figures"), readable: false, reason: "unreadable" }, { resource: file("agenda"), readable: false, reason: "unreadable" }]);
  // Read again, the audience is the one with the guest, and the file is not readable for it either.
  assert.equal((await world.audiences.readable(await world.now(call()), [file("figures")]))[0].readable, false);
  // Once the guest has left, the audience is read again and the file is readable for it. The one held stays refused:
  // this place counts every join and leave in its own revision, so the people of then are not taken for those of now.
  world.leave("gus");
  world.pass(60_000);
  assert.equal((await world.audiences.readable(await world.now(call()), [file("figures")]))[0].readable, true);
  assert.equal((await world.audiences.readable(audience, [file("figures")]))[0].readable, false);
  // And when the place is gone, nothing is readable for it.
  world.leave("ada"); world.leave("bob");
  assert.equal((await world.audiences.readable(audience, [file("figures")]))[0].readable, false);
});

test("only an audience read here is checked for, and it cannot be changed in the caller's hands (AGH-011)", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "members" }, "viewer");
  world.join("ada"); world.join("gus");
  const audience = await world.now(call());
  // A list made elsewhere, or a copy of a real one, is no audience: a caller cannot leave the guest out by hand.
  const made: Audience = { workspace: WORKSPACE, place: { type: "rtc.call", id: "standup" }, revision: audience.revision, principals: [{ id: "ada", role: "owner" }] };
  await assert.rejects(world.audiences.readable(made, [file("figures")]), /read with `of`/);
  await assert.rejects(world.audiences.readable(structuredClone(audience), [file("figures")]), /read with `of`/);
  // Neither the list, nor a person in it, nor the place can be changed: making the guest a member, removing them, or
  // pointing the audience at another place all fail, and the file shared with members stays unreadable to the room.
  const gus = audience.principals.find((principal) => principal.id === "gus")!;
  assert.throws(() => { (gus as { role: string }).role = "member"; }, TypeError);
  assert.throws(() => { (audience.principals as AudiencePrincipal[]).pop(); }, TypeError);
  assert.throws(() => { (audience.place as { id: string }).id = "other"; }, TypeError);
  assert.throws(() => { (audience as { revision: string }).revision = "x"; }, TypeError);
  assert.deepEqual(await world.audiences.readable(audience, [file("figures")]), [{ resource: file("figures"), readable: false, reason: "unreadable" }]);
});

test("a check costs one question per person and kind, stops at the first refusal, is cut to the bound and reused for five seconds", async () => {
  const world = await setup({ candidates: 3 });
  for (const id of ["figures", "agenda"]) await world.authorization.grant(as("ada", "owner"), file(id), { kind: "members" }, "viewer");
  world.join("ada"); world.join("bob"); world.join("mei");
  const audience = await world.now(call());
  // Three people, two files: three questions, each for both files at once.
  assert.deepEqual((await world.audiences.readable(audience, [file("figures"), file("agenda"), file("figures")])).map((verdict) => verdict.readable), [true, true, true]);
  assert.deepEqual(world.asked, ["ada:drive.file:2", "bob:drive.file:2", "mei:drive.file:2"]);

  // Immediately before the answer, with the same people present: who is present is read again, and nobody is asked twice.
  world.pass(2_000);
  const again = await world.now(call());
  assert.equal(again.revision, audience.revision);
  assert.equal((await world.audiences.readable(again, [file("figures"), file("agenda")])).every((verdict) => verdict.readable), true);
  assert.equal(world.asked.length, 3);
  // The cheaper candidate check and the full check are answered apart: one never stands for the other.
  await world.audiences.readable(again, [file("figures")], "candidate");
  assert.equal(world.asked.length, 6);
  // After five seconds everything is asked again, though nobody joined or left.
  world.pass(5_001);
  await world.audiences.readable(await world.now(call()), [file("figures")]);
  assert.equal(world.asked.length, 9);

  // Access taken away is seen at the next check after the reuse time, without anyone joining.
  await world.authorization.revoke(as("ada", "owner"), file("figures"), { kind: "members" });
  world.pass(5_001);
  world.asked.length = 0;
  assert.deepEqual((await world.audiences.readable(await world.now(call()), [file("figures"), file("agenda")])).map((verdict) => verdict.readable), [false, true]);
  // Bob could not read the figures, so Mei was asked about the agenda alone.
  assert.deepEqual(world.asked, ["ada:drive.file:2", "bob:drive.file:2", "mei:drive.file:1"]);

  // Past the bound on candidates nothing is checked: what was asked beyond it is not readable.
  world.pass(5_001);
  world.asked.length = 0;
  for (const id of ["c1", "c2", "c3", "c4"]) { world.files.set(id, { owner: "ada", parents: [] }); await world.authorization.grant(as("ada", "owner"), file(id), { kind: "members" }, "viewer"); }
  world.pass(5_001);
  assert.deepEqual((await world.audiences.readable(await world.now(call()), ["c1", "c2", "c3", "c4"].map(file))).map((verdict) => [verdict.readable, verdict.reason]),
    [[true, undefined], [true, undefined], [true, undefined], [false, "unreadable"]]);
  assert.deepEqual(world.asked, ["ada:drive.file:3", "bob:drive.file:3", "mei:drive.file:3"]);
  // What was kept counts towards the bound too: of four asked again, the fourth is not answered, though kept.
  world.asked.length = 0;
  assert.deepEqual((await world.audiences.readable(await world.now(call()), ["c4", "c1", "c2", "c3"].map(file))).map((verdict) => verdict.readable), [true, true, true, false]);
  assert.deepEqual(world.asked, ["ada:drive.file:1", "bob:drive.file:1", "mei:drive.file:1"]);
});

test("what was found is forgotten when access changes, is never used for longer than five seconds, and not after the clock went back", async () => {
  const world = await setup({ seconds: 60 });
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "members" }, "viewer");
  world.join("ada"); world.join("bob");
  await world.audiences.readable(await world.now(call()), [file("figures")]);
  assert.equal(world.asked.length, 2);
  // An organization's setting above five seconds is held to five.
  world.pass(5_001);
  await world.audiences.readable(await world.now(call()), [file("figures")]);
  assert.equal(world.asked.length, 4);
  // Access taken away is obeyed at once in this process: the change's event forgets what was kept.
  await world.authorization.revoke(as("ada", "owner"), file("figures"), { kind: "members" });
  world.heard("authorization.access.changed");
  assert.equal((await world.audiences.readable(await world.now(call()), [file("figures")]))[0].readable, false);
  assert.equal(world.asked.length, 6);
  // Another organization's change forgets nothing here, and an event that changes nobody's reading forgets nothing.
  world.heard("authorization.access.changed", "other");
  world.heard("chat.message.created");
  await world.audiences.readable(await world.now(call()), [file("figures")]);
  assert.equal(world.asked.length, 6);
  // A clock that went back does not make an old verdict young.
  world.pass(-10_000);
  await world.audiences.readable(await world.now(call()), [file("figures")]);
  assert.equal(world.asked.length, 8);
});

test("a change heard while a check is running keeps that check's answers from being kept", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "members" }, "viewer");
  world.join("ada"); world.join("bob");
  const audience = await world.now(call());
  // Bob's reading is decided as before the change; the change is committed and heard before the check ends.
  world.hooks.afterRead = async (person) => {
    if (person !== "bob") return;
    world.hooks.afterRead = undefined;
    await world.authorization.revoke(as("ada", "owner"), file("figures"), { kind: "members" });
    world.heard("authorization.access.changed");
  };
  assert.equal((await world.audiences.readable(audience, [file("figures")]))[0].readable, true);
  // What that check found from before the change is not kept: the next check asks again and sees the change.
  const asked = world.asked.length;
  assert.equal((await world.audiences.readable(await world.now(call()), [file("figures")]))[0].readable, false);
  assert.ok(world.asked.length > asked);
});

test("what is kept is forgotten on every change that moves who reads what, and when the bus resumes after missing events", async () => {
  const world = await setup();
  await world.authorization.grant(as("ada", "owner"), file("figures"), { kind: "members" }, "viewer");
  world.join("ada"); world.join("bob");
  const check = async () => { const asked = world.asked.length; await world.audiences.readable(await world.now(call()), [file("figures")]); return world.asked.length > asked; };
  assert.equal(await check(), true);
  assert.equal(await check(), false, "kept");
  for (const type of ["drive.drive.changed", "drive.drive.member.removed", "organization.member.changed", "organization.group.admin.added", "organization.group.admin.removed", "knowledge.indexing.changed"]) {
    world.heard(type);
    assert.equal(await check(), true, type);
    assert.equal(await check(), false, type + ", then kept again");
  }
  world.resumed();
  assert.equal(await check(), true, "after the bus resumed");
});

test("the revision is the same on machines that share the key, differs on those that do not, and the key is read once", async () => {
  let reads = 0;
  const machine = (key: Buffer) => {
    const audiences = createAudiences({ authorization: { resolves: () => false, placementsOf: async () => undefined, readableAmong: async () => undefined }, key: () => { reads++; return key; } });
    audiences.register({ place: "rtc.call", present: async (workspace, place) => ({ workspace, place: { type: "rtc.call", id: place }, revision: "1", principals: [{ id: "ada", role: "owner" }, { id: "gus", role: "guest" }] }) });
    return audiences;
  };
  const shared = Buffer.alloc(32, 7);
  const [one, two, other] = [machine(shared), machine(shared), machine(Buffer.alloc(32, 9))];
  const revision = (await one.of(call()))!.revision;
  assert.equal((await two.of(call()))!.revision, revision);
  assert.notEqual((await other.of(call()))!.revision, revision);
  await one.of(call());
  assert.equal(reads, 3, "once for each machine");
});
