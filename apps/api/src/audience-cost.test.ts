import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAudiences } from "@open-workspace/authorization-server/audiences";
import { createAuthorization } from "@open-workspace/authorization-server/service";
import { AUDIENCE_DEFAULTS, audienceChecks, type AudiencePrincipal } from "@open-workspace/core/audience";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { Placement } from "@open-workspace/server-core/authorization";

/*
 * What an audience check costs (AX2; docs/design/agent-host.md, section 9), with the authorization service over each
 * database's own grants: one check is principals × candidates decisions, made in one read of the grants per person
 * present; what was found is used again for five seconds while the same people are present; and the design's bounds
 * hold, 40 candidates and 500 people. The decisions and the reads are counted and asserted. The times are this
 * machine's, printed for the record in the authorization module's design, and held only to a generous ceiling so
 * that a slow runner does not fail the suite.
 */

const WORKSPACE = "default";
const FILES = AUDIENCE_DEFAULTS.candidates;
const file = (id: string): ResourceRef => ({ workspace: WORKSPACE, type: "drive.file", id });
const owner: ExecutionContext = { workspace: WORKSPACE, role: "owner", actor: { id: "owner", name: "owner", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "seed" };
const percentile = (values: number[], share: number) => [...values].sort((left, right) => left - right)[Math.min(values.length - 1, Math.ceil(values.length * share) - 1)];

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an audience check is principals × candidates decisions in one read per person, reused for five seconds, within the design's bounds", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const directory = mkdtempSync(join(tmpdir(), "workspace-audience-cost-"));
  t.after(() => removeTestDirectory(directory));
  const database = await openWorkspaceDatabase(engine, { directory, ...(pg ? { url: await pg.database() } : {}) });
  t.after(() => database.close());

  // Forty files in eight folders, as a meeting's material lies in Drive: half shared with every member at the folder,
  // half with each person by name on the file, so that a decision reads inherited grants and direct ones.
  const people = Array.from({ length: AUDIENCE_DEFAULTS.principals + 1 }, (_unused, position) => `person-${String(position).padStart(3, "0")}`);
  const placements = new Map<string, Placement>();
  for (let folder = 0; folder < 8; folder++) placements.set(`folder-${folder}`, { owner: "owner", parents: [] });
  for (let position = 0; position < FILES; position++) placements.set(`file-${position}`, { owner: "owner", parents: [`folder-${position % 8}`] });
  const authorization = createAuthorization({ repository: database.access, groupsOf: async () => [], isMember: async () => true, policy: async () => ({ floors: {}, shareWithMembers: true }) });
  authorization.register({ type: "drive.file", async resolve(_workspace, ids) { return new Map(ids.filter(id => placements.has(id)).map(id => [id, placements.get(id)!])); } });
  for (let folder = 0; folder < 4; folder++) await authorization.grant(owner, file(`folder-${folder}`), { kind: "members" }, "viewer");
  const direct = Array.from({ length: FILES }, (_unused, position) => position).filter(position => position % 8 >= 4);
  // Sixteen people are named on each file: the call's own. The large audience reads by the folders alone, below.
  for (const position of direct) for (const person of people.slice(0, 16)) await authorization.grant(owner, file(`file-${position}`), { kind: "user", id: person }, "viewer");

  let reads = 0, decisions = 0;
  const audiences = createAudiences({
    authorization: {
      resolves: authorization.resolves,
      async readableAmong(context, type, ids) { reads++; decisions += ids.length; return authorization.readableAmong(context, type, ids); },
    },
  });
  const calls = new Map<string, AudiencePrincipal[]>();
  audiences.register({ place: "rtc.call", present: async (workspace, id) => calls.has(id) ? { workspace, place: { type: "rtc.call", id }, revision: "", principals: calls.get(id)! } : undefined });
  const room = (id: string, count: number) => { calls.set(id, people.slice(0, count).map(person => ({ id: person, role: "member" }))); return { workspace: WORKSPACE, type: "rtc.call", id }; };
  const candidates = Array.from({ length: FILES }, (_unused, position) => file(`file-${position}`));
  async function check(place: ResourceRef, resources: ResourceRef[]) {
    const before = { reads, decisions, at: performance.now() };
    const audience = await audiences.of(place);
    const verdicts = await audiences.readable(audience!, resources);
    return { audience: audience!, verdicts, ms: performance.now() - before.at, reads: reads - before.reads, decisions: decisions - before.decisions };
  }

  // A call of 16 with 40 candidates: 640 decisions, in 16 reads, every source readable.
  const times: number[] = [];
  for (let round = 0; round < 25; round++) {
    const done = await check(room(`call-${round}`, 16), candidates);
    assert.equal(done.verdicts.every(verdict => verdict.readable), true);
    assert.deepEqual([done.reads, done.decisions], [16, audienceChecks(done.audience, FILES)]);
    assert.equal(done.decisions, 640);
    times.push(done.ms);
  }
  // Immediately before the answer, the same people present: who is present is read, and nobody is asked again.
  const again = await check(room("call-0", 16), candidates);
  assert.deepEqual([again.reads, again.decisions, again.verdicts.every(verdict => verdict.readable)], [0, 0, true]);
  // The passages an answer kept, eight by default, when someone joined meanwhile: 17 reads of 8.
  const kept = await check(room("call-0", 17), candidates.slice(0, 8));
  assert.deepEqual([kept.reads, kept.decisions], [17, 136]);
  // The seventeenth person is named on no file: what is shared by name is not readable to the room, and the
  // people after the one who could not read are asked about what is left alone.
  assert.deepEqual(kept.verdicts.map(verdict => verdict.readable), candidates.slice(0, 8).map((_file, position) => position % 8 < 4));

  // The bound: 500 people are checked, for what every member reads; one more and nothing is, with nobody asked.
  const shared = candidates.filter((_file, position) => position % 8 < 4);
  const large = await check(room("all-hands", AUDIENCE_DEFAULTS.principals), candidates);
  assert.deepEqual(large.verdicts.map(verdict => verdict.readable), candidates.map((_file, position) => position % 8 < 4));
  // Sixteen people read all forty; the seventeenth ends the question for the twenty named files; the rest read twenty.
  assert.deepEqual([large.reads, large.decisions], [500, 16 * 40 + 40 + 483 * 20]);
  const most = await check(room("town-hall", AUDIENCE_DEFAULTS.principals), shared);
  assert.deepEqual([most.reads, most.decisions], [500, 500 * 20]);
  const over = await check(room("too-large", AUDIENCE_DEFAULTS.principals + 1), candidates);
  assert.deepEqual([over.reads, over.verdicts.some(verdict => verdict.readable)], [0, false]);

  const figures = {
    engine, call: { people: 16, candidates: FILES, decisions: 640, medianMs: Math.round(percentile(times, 0.5)), p95Ms: Math.round(percentile(times, 0.95)) },
    reusedMs: Number(again.ms.toFixed(2)), joinedMs: Math.round(kept.ms),
    bound: { people: AUDIENCE_DEFAULTS.principals, candidates: FILES, decisions: large.decisions, ms: Math.round(large.ms) },
  };
  t.diagnostic("audience check cost " + JSON.stringify(figures));
  // Generous ceilings: a check for a call must not take a turn's time, and the bound must stay answerable.
  assert.ok(percentile(times, 0.95) < 2_000, `A call's check took ${figures.call.p95Ms} ms at the 95th percentile.`);
  assert.ok(large.ms < 30_000, `The largest audience took ${figures.bound.ms} ms.`);
});
