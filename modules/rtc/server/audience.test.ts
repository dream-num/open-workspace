import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { callAudience } from "./audience.ts";
import type { CallRecord, ParticipantRecord } from "./repository.ts";

/* Who is present in a call for the audience service (AX2; AGH-010, AGH-011): everyone admitted who has not left, people only. */

const participant = (user: string, change: Partial<ParticipantRecord> = {}): ParticipantRecord => ({
  id: `p-${user}`, workspace: "acme", call: "c1", user, name: user, role: "participant", admission: "admitted", source: "origin", reason: "", joinedAt: 1,
  stopped: { audio: false, video: false, screen: false }, revision: 1, ...change,
});

test("a call's audience is everyone admitted who has not left, guests among them, and no agent", async () => {
  let state: CallRecord["state"] = "active";
  /** How many accounts each reading of agents was asked about: one read per reading of the call. */
  const reads: number[] = [];
  const people = [participant("ada", { role: "host" }), participant("bob"), participant("gus", { role: "guest" }), participant("waiting", { admission: "waiting" }),
    participant("left", { admission: "left", leftAt: 5 }), participant("agent-ada", { role: "cohost" }), participant("former")];
  const roles = new Map<string, WorkspaceRole>([["ada", "owner"], ["bob", "member"], ["gus", "guest"], ["waiting", "member"], ["left", "member"]]);
  const source = callAudience({
    call: async (workspace, id) => workspace === "acme" && id === "c1" ? { id, workspace, state } as CallRecord : undefined,
    participants: async () => people,
  }, { roles: async (_workspace, users) => new Map(users.filter((user) => roles.has(user)).map((user) => [user, roles.get(user)!])) },
  { people: async (_workspace, ids) => { reads.push(ids.length); return ids.filter((id) => id === "agent-ada").map((id) => ({ id, name: "Mochi \u00b7 Ada's agent" })); } });
  assert.equal(source.place, "rtc.call");
  const audience = await source.present("acme", "c1");
  // Someone the organization no longer has as a member is still in the room: listed, so that nothing is read to it.
  assert.deepEqual(audience?.principals, [{ id: "ada", role: "owner" }, { id: "bob", role: "member" }, { id: "gus", role: "guest" }, { id: "former", role: "guest" }]);
  assert.deepEqual(audience?.place, { type: "rtc.call", id: "c1" });
  assert.deepEqual(reads, [5]);

  // Its revision differs once someone was admitted or left.
  people.push(participant("mei"));
  roles.set("mei", "member");
  const larger = await source.present("acme", "c1");
  assert.notEqual(larger?.revision, audience?.revision);
  people.pop();
  assert.equal((await source.present("acme", "c1"))?.revision, audience?.revision);

  // A call that ended, or another organization's, has no audience.
  assert.equal(await source.present("other", "c1"), undefined);
  state = "ended";
  assert.equal(await source.present("acme", "c1"), undefined);
});
