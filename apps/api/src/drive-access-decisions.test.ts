import assert from "node:assert/strict";
import { test } from "node:test";
import { requestPage, type WorkspaceRequest } from "@open-workspace/core/request";
import { FILES_REPOSITORY } from "@open-workspace/drive-server/repository";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { REQUESTS, type Requests } from "@open-workspace/server-core/requests";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": access and the winning Drive decision commit together", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let requests!: Requests;
  let hold: ((user: string) => Promise<void>) | undefined;
  let failPublication: string | undefined;
  let administrativeGrants = 0;
  const modules = installed.map(module => module.manifest.id !== "files" ? module : { ...module, start(context, services) {
    requests = services.find(REQUESTS)!;
    const files = services.get(FILES_REPOSITORY);
    const authorization = services.find(AUTHORIZATION)!;
    const elevated = authorization.administerGrant.bind(authorization);
    t.mock.method(authorization, "administerGrant", (...args: Parameters<Authorization["administerGrant"]>) => {
      administrativeGrants++;
      return elevated(...args);
    });
    const list = files.teamDrives.bind(files);
    t.mock.method(files, "teamDrives", async (workspace: string, user: string) => {
      const snapshot = await list(workspace, user);
      await hold?.(user);
      return snapshot;
    });
    const events = services.find(EVENTS)!;
    const publish = events.publish.bind(events);
    t.mock.method(events, "publish", async (...args: Parameters<Events["publish"]>) => {
      if (failPublication && args[1] === "workspace.request.approved" && args[3]?.subject === failPublication) {
        throw new Error("Fixture refused the request event.");
      }
      return publish(...args);
    });
    return module.start(context, services);
  } } satisfies typeof module);
  const site = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,notifications",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, modules)
    .finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await site.person("ada", "owner"), manager = await site.person("grace", "admin"), employee = await site.person("bob", "member");
  const ok = async (id: string, input: object, who = owner) => {
    const res = await site.capability(id, input, who);
    assert.equal(res.status, 200, id + ": " + JSON.stringify(res.body));
    return res.body;
  };
  const drive = (await ok("drive.drive.create", { name: "Sales" })).id;
  await ok("drive.drive.member.add", { id: drive, userId: "grace", role: "manager" });
  const request = async (name: string, shared = true, role = "editor", message?: string) => {
    const file = (await ok("drive.folder.create", { name, ...(shared && { folder: drive }) })).id;
    const asked: WorkspaceRequest = await ok("drive.access.request", { id: file, role, ...(message && { message }) }, employee);
    return { file, asked };
  };
  const grant = async (file: string) => (await ok("drive.access.get", { id: file })).grants.find((entry: { subject: { id?: string } }) => entry.subject.id === "bob");
  const decide = (id: string, decision: "approve" | "decline", who = owner) => site.capability("workspace.request.decide", { id, decision }, who);
  const notices = async (id: string) => (await ok("notifications.notification.list", { app: "requests" }, employee)).notifications.filter((item: { link?: string }) => item.link === requestPage(id));

  // Pause the real initial membership read after it saw a manager. The other HTTP call completes before the
  // first resumes with its old snapshot, so both database engines exercise the same ordering.
  const afterAdmission = async (id: string, whileWaiting: () => Promise<void>) => {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    let arrived = false;
    hold = async user => {
      if (user !== "grace") return;
      hold = undefined;
      arrived = true;
      await waiting;
    };
    const late = decide(id, "approve", manager);
    try {
      await t.waitFor(() => assert.ok(arrived));
      await whileWaiting();
    } finally { release(); }
    return late;
  };

  // Identical words entered by an employee remain their note, even when the app uses those words for system reviews.
  const note = "A human reviewer must approve this organization task.";
  const denied = await request("Declined while the other manager was deciding", true, "editor", note);
  const read = await ok("workspace.request.get", { id: denied.asked.id }, manager);
  assert.deepEqual([read.message, read.systemMessage], [note, undefined]);
  const late = await afterAdmission(denied.asked.id, async () => {
    assert.equal((await decide(denied.asked.id, "decline")).status, 200);
  });
  assert.equal(late.status, 409);
  assert.equal(await grant(denied.file), undefined);
  assert.equal((await ok("workspace.request.get", { id: denied.asked.id }, employee)).state, "declined");
  assert.equal((await notices(denied.asked.id)).length, 1);

  const reassigned = await request("Manager removed before giving access");
  const former = await afterAdmission(reassigned.asked.id, async () => {
    await ok("drive.drive.member.update", { id: drive, userId: "grace", role: "viewer" });
  });
  assert.equal(former.status, 404);
  assert.equal(await grant(reassigned.file), undefined);
  assert.equal((await ok("workspace.request.get", { id: reassigned.asked.id }, employee)).state, "waiting");
  assert.equal((await notices(reassigned.asked.id)).length, 0);

  failPublication = reassigned.asked.id;
  assert.equal((await decide(reassigned.asked.id, "approve")).status, 500);
  failPublication = undefined;
  assert.equal(await grant(reassigned.file), undefined);
  assert.equal((await site.capability("drive.file.read", { id: reassigned.file }, employee)).status, 404);
  assert.equal((await ok("workspace.request.get", { id: reassigned.asked.id }, employee)).state, "waiting");
  assert.equal((await notices(reassigned.asked.id)).length, 0);
  assert.equal((await decide(reassigned.asked.id, "approve")).status, 200);
  assert.equal((await decide(reassigned.asked.id, "approve")).status, 200);
  assert.equal((await grant(reassigned.file)).role, "editor");
  assert.equal((await notices(reassigned.asked.id)).length, 1);

  const upgraded = await request("An intervening editor grant", true, "commenter");
  await ok("drive.access.grant", { id: upgraded.file, subject: { kind: "user", id: "bob" }, role: "editor" });
  assert.equal((await decide(upgraded.asked.id, "approve")).status, 200);
  assert.equal((await grant(upgraded.file)).role, "editor");
  await ok("drive.file.update", { id: upgraded.file, name: "Still an editor" }, employee);

  await ok("drive.drive.member.update", { id: drive, userId: "grace", role: "manager" });
  const limited = await request("Members of this drive only");
  await ok("drive.drive.update", { id: drive, settings: { allowNonMembers: false }, expectedVersion: (await ok("drive.drive.get", { id: drive })).settingsVersion });
  assert.equal((await decide(limited.asked.id, "approve", manager)).status, 403);
  assert.equal(administrativeGrants, 0);
  assert.equal(await grant(limited.file), undefined);

  const obsolete = await request("Trashed before administrator escalation", false);
  const mounted = await request("Externally managed before administrator escalation", false);
  const escalated = await request("Administrator fallback on an available file", false);
  await ok("drive.file.trash", { id: obsolete.file });
  const [mount] = await site.database.files.catalog("default", [mounted.file]);
  // A source is immutable after insertion. Model a restored catalog whose retained request names a mount.
  await site.database.files.atomically(async files => {
    await files.remove("default", [mount.id]);
    await files.put("default", mount.owner, { ...mount, source: { provider: "nextcloud", id: "remote-folder" } });
  });
  assert.equal((await site.database.files.catalog("default", [mount.id]))[0].source?.provider, "nextcloud");
  await requests.sweep(Math.max(obsolete.asked.expiresAt, mounted.asked.expiresAt, escalated.asked.expiresAt) + 1);
  assert.equal((await decide(obsolete.asked.id, "approve", manager)).status, 412);
  assert.equal((await ok("workspace.request.get", { id: obsolete.asked.id }, employee)).state, "waiting");
  assert.equal((await decide(obsolete.asked.id, "decline", manager)).status, 200);
  assert.equal((await decide(mounted.asked.id, "approve", manager)).status, 412);
  assert.equal((await decide(mounted.asked.id, "decline", manager)).status, 200);
  assert.equal((await decide(escalated.asked.id, "approve", manager)).status, 200);
  assert.equal(administrativeGrants, 1);
});
