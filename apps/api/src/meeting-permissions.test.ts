import { rtcModule } from "@open-workspace/rtc-server";
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultCallPolicy } from "@open-workspace/core/call";
import { toolName } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { ARTIFACT_PERMISSIONS, RTC_PERMISSIONS, type ArtifactJobGrant, type ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": meeting artifacts have separate permissions and restricted service audit (RAT-12)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const workspace = "default";
  const recording = { workspace, type: "recording.recording", id: "recording-1" };
  const transcript = { workspace, type: "transcription.transcript", id: "transcript-1" };
  const origin = { workspace, type: "meetingfixture.origin", id: "source-1" };
  const call = { workspace, type: "rtc.call", id: "call-1" };
  let operations!: ArtifactPermissions;
  let mayProcess = true;
  const grant: ArtifactJobGrant = { service: "speech", action: "transcript.create", taskId: "speech-job", onBehalfOf: "owner",
    resource: recording, revision: 2, model: "speech-test" };
  // R2 owns the call membership, through its R1 port here. R5's recording module owns the source artifact: its row is below.
  const calls = rtcModule({
        async membership(ws, id, user) {
          if (ws !== workspace || id !== call.id || !["host", "owner", "participant"].includes(user)) return;
          return { workspace: ws, call: id, participant: user, user, role: user === "host" ? "host" : "participant", admission: "admitted",
            policy: defaultCallPolicy, policyRevision: 1, mediaEpoch: 1 };
        },
        async endpoint() { return undefined; }, async mediaObject() { return undefined; },
      });
  const fixture: ServerModule = {
    manifest: { id: "meetingfixture", version: "1.0.0", platform: PLATFORM_API, testing: true, requires: [AUTHORIZATION, RTC_PERMISSIONS, ARTIFACT_PERMISSIONS] },
    start(_ctx, services) {
      services.get(AUTHORIZATION).register({ type: origin.type, async resolve(ws, ids) {
        return new Map(ws === workspace && ids.includes(origin.id) ? [[origin.id, { owner: "host", parents: [] }]] : []);
      } });
      operations = services.get(ARTIFACT_PERMISSIONS);
      operations.register("transcription.transcript", { async get(ws, id) {
        if (ws === workspace && id === transcript.id) return { resource: transcript, callId: call.id, owner: "participant", revision: 1, source: recording };
      } });
      operations.registerJobs("speech", { async grant(ws, taskId) { return ws === workspace && grant.taskId === taskId ? grant : undefined; },
        async regionAllows() { return mayProcess; } });
      return {};
    },
  };
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_RECORDING_ALLOWED: "true",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...installed.filter(m => m.manifest.id !== "transcription" && m.manifest.id !== "minutes").map(m => m.manifest.id === "rtc" ? calls : m), fixture]);
  if (pg) t.after(() => pg.stop());
  // A finished recording of the call, owned by "owner", at revision 2, as the recording module keeps one (R5).
  await app.database.recordings.add({ workspace, id: recording.id, call: call.id, origin: { type: origin.type, id: origin.id }, mode: "audio", state: "ready",
    startedBy: { id: "owner", name: "owner" }, operationId: "fixture", requestedAt: Date.now(), startedAt: Date.now(), endedAt: Date.now(), revision: 2, updatedAt: Date.now(),
    tracks: [], marks: [], objects: [], gaps: [] });
  const participant = await app.person("participant", "member");
  const host = await app.person("host", "owner");
  const owner = await app.person("owner", "member");
  const request = (headers: typeof participant, id: string, type: string, action: string) => app.capability("recording.permission.check", { id, type, action }, headers);
  assert.equal((await request(participant, call.id, call.type, "recording.start")).status, 403);
  assert.equal((await request(host, call.id, call.type, "recording.start")).status, 200);
  for (const action of ["recording.export", "transcript.create", "recording.share"]) {
    assert.equal((await request(participant, recording.id, recording.type, action)).status, 404);
    assert.equal((await request(host, recording.id, recording.type, action)).status, 404);
  }
  assert.equal((await request(owner, recording.id, recording.type, "recording.share")).status, 404, "source has not been shared");
  const give = async (type: string, id: string, who: string, role: "viewer" | "editor" | "manager") => app.database.access.putGrant(workspace, {
    type, resource: id, subject: { kind: "user", id: who }, role, grantedBy: "host", grantedAt: 1 });
  await give(origin.type, origin.id, "owner", "manager");
  assert.equal((await request(owner, recording.id, recording.type, "recording.share")).status, 200);
  await give(recording.type, recording.id, "participant", "editor");
  assert.equal((await request(participant, transcript.id, transcript.type, "transcript.share")).status, 403, "sharing a transcript requires sharing its source recording");
  await give(recording.type, recording.id, "participant", "viewer");
  assert.equal((await request(participant, recording.id, recording.type, "recording.read")).status, 200);
  assert.equal((await request(participant, recording.id, recording.type, "recording.export")).status, 403);
  const program = await app.app("Participant's assistant", participant);
  const mcp = await app.mcp("tools/call", { name: toolName("recording.permission.check"), arguments: { id: recording.id, type: recording.type, action: "transcript.create" } }, program.headers);
  assert.equal(mcp.body.result.isError, true);
  const readOnly = await app.app("Observer", owner, "read");
  const limited = await app.mcp("tools/call", { name: toolName("recording.permission.check"), arguments: { id: recording.id, type: recording.type, action: "recording.share" } }, readOnly.headers);
  assert.equal(limited.body.result.isError, true, "an application cannot use a permission beyond its grant");
  const worker: ExecutionContext = { workspace, actor: { kind: "system", id: "service:speech", name: "Speech" }, scopes: ["read", "write"], channel: "automation", requestId: "job-1", taskId: grant.taskId };
  await operations.job(worker, recording, "transcript.create");
  const [audit] = await app.database.work.audit.list({ workspace, limit: 20, actor: worker.actor.id, capability: "recording.permission.transcript.create" });
  assert.equal(audit.outcome, "done");
  assert.equal(audit.taskId, grant.taskId);
  assert.deepEqual(audit.operation, { service: "speech", onBehalfOf: "owner", model: "speech-test", resource: recording, parent: call, resourceRevision: 2 });
  const delegated = { ...worker, requestId: "extra-data" };
  await operations.job(delegated, { ...recording, ...{ personalNote: "private text" } }, grant.action);
  const [clean] = await app.database.work.audit.list({ workspace, limit: 1, actor: worker.actor.id });
  assert.deepEqual(clean.operation?.resource, recording);
  const external = { ...recording, source: { connection: "external", id: "different" } };
  await assert.rejects(operations.job(worker, external, grant.action), { code: "forbidden" });
  const [refused] = await app.database.work.audit.list({ workspace, limit: 1, actor: worker.actor.id });
  assert.equal(refused.operation?.resource, undefined);
  mayProcess = false;
  await assert.rejects(operations.job(worker, recording, grant.action), { code: "forbidden" });
  await assert.rejects(operations.job({ ...worker, taskId: "some-other-job" }, recording, grant.action), { code: "forbidden" });
  await assert.rejects(operations.job(worker, { ...recording, id: "other" }, grant.action), { code: "forbidden" });
  await assert.rejects(operations.job(worker, recording, "recording.share"), { code: "forbidden" });
  mayProcess = true;
  grant.revision = 1;
  await assert.rejects(operations.job(worker, recording, grant.action), { code: "forbidden" });
  grant.revision = 2;
  await app.database.organization.putMember(workspace, "owner", "member", "suspended", "test", Date.now());
  await assert.rejects(operations.job(worker, recording, grant.action), { code: "forbidden" });
  await app.database.access.removeGrant(workspace, recording.type, recording.id, { kind: "user", id: "participant" });
  assert.equal((await request(participant, recording.id, recording.type, "recording.read")).status, 404);
  const [human] = await app.database.work.audit.list({ workspace, limit: 20, actor: "participant", capability: "recording.permission.recording.export" });
  assert.equal(human.actor.kind, "person");
  assert.equal(human.outcome, "forbidden");
  assert.equal(human.operation?.service, undefined);
});
