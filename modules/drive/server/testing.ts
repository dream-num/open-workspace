import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultTeamDriveSettings } from "@open-workspace/core/team-drives";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { FilesRepository } from "./repository.ts";

/*
 * What every store of the file catalog must do, as tests. Each implementation runs them: the database layer's
 * (platform/database) and the one in memory (memory.ts). A new store, such as PostgreSQL's, runs them too.
 */

// What a caller receives, as JSON: a field that is undefined is absent, however the store keeps it.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const entry = (id: string, more: Partial<WorkspaceFile> = {}): WorkspaceFile =>
  ({ id, name: id, kind: "folder", parentId: null, createdAt: 1, modifiedAt: 2, ...more });

export function filesRepositoryContract(name: string, make: () => FilesRepository | Promise<FilesRepository>) {
  // Two organizations every store knows: the database's first one, and one the test made.
  const [one, two] = ["default", "other"];

  test(`${name}: team Drive membership and policy stay in their organization`, async () => {
    const store = await make();
    await store.atomically(async (inside) => {
      await inside.put(one, "ada", entry("team", { kind: "project" }));
      await inside.createTeamDrive(one, "team", "ada");
    });
    const [drive] = await store.teamDrives(one, "ada");
    assert.equal(drive.role, "manager");
    assert.deepEqual(drive.settings, defaultTeamDriveSettings);
    assert.deepEqual(await store.teamDrives(two, "ada"), []);

    await store.putTeamDriveMember(one, "team", "grace", "contributor");
    assert.equal((await store.teamDrives(one, "grace"))[0].role, "contributor");
    await store.putTeamDriveMember(one, "team", "grace", null);
    assert.equal((await store.teamDrives(one, "grace"))[0].removed, true);
    assert.deepEqual((await store.teamDriveMembers(one, "team")).map(({ userId, role }) => ({ userId, role })),
      [{ userId: "ada", role: "manager" }]);

    const changed = { ...drive, settings: { ...drive.settings, allowViewerCopies: false } };
    assert.equal(await store.putTeamDriveSettings(two, changed), false);
    assert.equal(await store.putTeamDriveSettings(one, changed), true);
    assert.equal(await store.putTeamDriveSettings(one, drive), false, "a stale update cannot loosen a ceiling");
    assert.equal((await store.teamDrives(one, "ada"))[0].settings.allowViewerCopies, false);
    await store.remove(one, ["team"]);
    assert.deepEqual(await store.teamDrives(one, "ada"), []);
    assert.deepEqual(await store.teamDriveMembers(one, "team"), []);
  });

  test(`${name}: an entry is its owner's, in its organization`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1"));
    await store.put(one, "grace", entry("g1"));
    assert.deepEqual((await store.list(one, "ada")).map((file) => file.id), ["a1"]);
    assert.deepEqual((await store.list(one, "nobody")), []);
    assert.deepEqual((await store.list(two, "ada")), [], "the same person in another organization has none of them");
  });

  test(`${name}: a file is handed to another owner within its organization alone`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1"));
    assert.equal(await store.setOwner(one, "a1", "grace"), true);
    assert.deepEqual([(await store.list(one, "ada")).length, (await store.list(one, "grace")).map((file) => file.id)], [0, ["a1"]]);
    assert.equal(await store.setOwner(two, "a1", "mallory"), false);
    assert.equal(await store.setOwner(one, "nothing", "grace"), false);
    assert.deepEqual((await store.list(one, "grace")).map((file) => file.id), ["a1"]);
  });

  test(`${name}: an entry is replaced by its id within its organization, and keeps its owner`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1", { size: 5 }));
    await store.put(one, "ada", entry("a1", { name: "Renamed" }));
    const [file] = await store.list(one, "ada");
    assert.equal(file.name, "Renamed");
    // A field left out is absent, as the page keeps it.
    assert.equal(file.size, undefined);
    // An editor's change is kept, and the file stays its owner's; another organization changes nothing.
    await store.put(one, "grace", entry("a1", { name: "Edited by Grace" }));
    await store.put(two, "ada", entry("a1", { name: "Taken across" }));
    assert.equal((await store.list(one, "ada"))[0].name, "Edited by Grace");
    assert.deepEqual(await store.list(one, "grace"), []);
    assert.deepEqual(await store.list(two, "ada"), []);
  });

  test(`${name}: the catalog is the organization's, whoever's each entry is`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1"));
    await store.put(one, "grace", entry("g1", { parentId: "a1", createdAt: 2 }));
    await store.put(two, "eve", entry("e1"));
    assert.deepEqual(plain(await store.catalog(one)).map(({ id, owner, parentId }: { id: string; owner: string; parentId: string | null }) => ({ id, owner, parentId })),
      [{ id: "a1", owner: "ada", parentId: null }, { id: "g1", owner: "grace", parentId: "a1" }]);
    assert.deepEqual((await store.catalog(two)).map((file) => file.id), ["e1"]);
  });

  test(`${name}: a star and an opening are each person's own, and go with the file`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1", { starred: true, openedAt: 5 }));
    assert.equal((await store.list(one, "ada"))[0].starred, undefined, "the entry keeps no star");
    await store.putMark(one, "ada", "a1", { starred: true });
    await store.putMark(one, "grace", "a1", { openedAt: 9 });
    await store.putMark(one, "ada", "a1", { openedAt: 7 });
    await store.putMark(one, "ada", "nothing", { starred: true });
    await store.putMark(two, "ada", "a1", { starred: true });
    assert.deepEqual(await store.marks(one, "ada"), { a1: { starred: true, openedAt: 7 } });
    assert.deepEqual(await store.marks(one, "grace"), { a1: { openedAt: 9 } });
    assert.deepEqual(await store.marks(two, "ada"), {});
    await store.putMark(one, "ada", "a1", { starred: false });
    assert.deepEqual(await store.marks(one, "ada"), { a1: { openedAt: 7 } });
    await store.remove(one, ["a1"]);
    assert.deepEqual(await store.marks(one, "grace"), {});
  });

  test(`${name}: an id names one file in the whole deployment`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1"));
    await store.put(two, "grace", entry("g1"));
    assert.deepEqual((await store.taken(["a1", "g1", "free"])).sort(), ["a1", "g1"]);
  });

  test(`${name}: content is kept by id, goes with its entry, and stays in its organization`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1", { kind: "sheet" }));
    assert.equal(await store.content(one, "a1"), undefined);
    await store.putContent(one, "a1", { kind: "snapshot", body: '{"id":"a1"}' });
    assert.deepEqual(plain(await store.content(one, "a1")), { kind: "snapshot", body: '{"id":"a1"}' });
    assert.equal(await store.content(two, "a1"), undefined, "another organization does not read it");
    await store.putContent(two, "a1", { kind: "snapshot", body: '{"forged":true}' });
    assert.deepEqual(plain(await store.content(one, "a1")), { kind: "snapshot", body: '{"id":"a1"}' }, "nor write it");
    await store.putContent(one, "a1", { kind: "bytes", mediaType: "text/csv" });
    assert.deepEqual(plain(await store.content(one, "a1")), { kind: "bytes", mediaType: "text/csv" });
    await store.remove(two, ["a1"]);
    assert.equal((await store.list(one, "ada")).length, 1, "another organization's entry is not removed");
    await store.remove(one, ["a1"]);
    assert.deepEqual(await store.list(one, "ada"), []);
    assert.equal(await store.content(one, "a1"), undefined);
  });

  test(`${name}: bytes are named by their key in the store of bytes, with their size and hash`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("u1", { kind: "upload" }));
    await store.put(one, "ada", entry("u2", { kind: "upload" }));
    await store.put(two, "grace", entry("g1", { kind: "upload" }));
    await store.put(one, "ada", entry("s1", { kind: "sheet" }));
    const stored = { kind: "bytes" as const, mediaType: "text/plain", blob: "u1.k1", size: 5, sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" };
    await store.putContent(one, "u1", stored);
    assert.deepEqual(plain(await store.content(one, "u1")), stored);
    // Content stored before N1 names no key: its bytes are under the file's id.
    await store.putContent(one, "u2", { kind: "bytes", mediaType: "image/png" });
    await store.putContent(two, "g1", { kind: "bytes", blob: "g1.k1", size: 1 });
    await store.putContent(one, "s1", { kind: "snapshot", body: "{}" });
    assert.deepEqual((await store.referencedBlobs(["u1.k1", "u1.k0", "u2", "g1.k1", "g1", "s1", "nothing"])).sort(), ["g1.k1", "u1.k1", "u2"]);
    await store.putContent(one, "u1", { ...stored, blob: "u1.k2" });
    assert.deepEqual(await store.referencedBlobs(["u1.k1", "u1.k2"]), ["u1.k2"]);
    await store.remove(one, ["u1"]);
    assert.deepEqual(await store.referencedBlobs(["u1.k2"]), []);
    assert.deepEqual(await store.referencedBlobs([]), []);
  });

  test(`${name}: an upload under way is kept in its organization, advanced only from where it was, and goes with its file`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("u1", { kind: "upload" }));
    await store.put(two, "grace", entry("g1", { kind: "upload" }));
    const upload = { id: "up1", fileId: "u1", user: "ada", size: 100, offset: 0, sha256: "ab", state: { key: "u1.k", offset: 0, store: { id: "p1" } }, createdAt: 1, expiresAt: 1000 };
    await store.putUpload(one, upload);
    await store.putUpload(one, { ...upload, id: "forged", fileId: "g1" });
    assert.deepEqual(plain(await store.upload(one, "up1")), upload);
    assert.equal(await store.upload(two, "up1"), undefined, "another organization does not find it");
    assert.equal(await store.upload(one, "forged"), undefined, "nor is one kept on another organization's file");
    assert.equal(await store.advanceUpload(one, "up1", 10, 50, upload.state), false, "it was not at 10");
    assert.equal(await store.advanceUpload(two, "up1", 0, 50, upload.state), false);
    const state = { key: "u1.k", offset: 50, store: { id: "p1", parts: [1] } };
    assert.equal(await store.advanceUpload(one, "up1", 0, 50, state), true);
    assert.deepEqual(plain(await store.upload(one, "up1")), { ...upload, offset: 50, state });
    assert.deepEqual((await store.expiredUploads(500)).map(({ id }) => id), []);
    assert.deepEqual((await store.expiredUploads(2000)).map(({ id, workspace }) => ({ id, workspace })), [{ id: "up1", workspace: one }]);
    await store.removeUpload(two, "up1");
    assert.ok(await store.upload(one, "up1"), "another organization does not remove it");
    await store.remove(one, ["u1"]);
    assert.equal(await store.upload(one, "up1"), undefined, "it goes with its file");
    await store.putUpload(one, { ...upload, id: "up2", fileId: "u1" });
    assert.equal(await store.upload(one, "up2"), undefined);
  });

  test(`${name}: a connection to an outside source is its person's own, in their organization`, async () => {
    const store = await make();
    const connection = { id: "c1", user: "ada", kind: "nextcloud", address: "https://cloud.example.com", account: "ada.l", name: "Ada L.", secret: "secret:1", createdAt: 1 };
    await store.putConnection(one, connection);
    await store.putConnection(one, { ...connection, id: "c2", user: "grace", account: "grace", createdAt: 2 });
    assert.deepEqual(plain(await store.connections(one, "ada")), [connection]);
    assert.deepEqual(await store.connections(two, "ada"), []);
    assert.equal(await store.removeConnection(one, "grace", "c1"), false, "nobody else removes it");
    assert.equal(await store.removeConnection(two, "ada", "c1"), false);
    assert.equal(await store.removeConnection(one, "ada", "c1"), true);
    assert.deepEqual(await store.connections(one, "ada"), []);
    assert.equal((await store.connections(one, "grace")).length, 1);
  });

  test(`${name}: a change made atomically is kept whole or not at all`, async () => {
    const store = await make();
    await store.atomically(async (inside) => {
      await inside.put(one, "ada", entry("kept"));
      await inside.putContent(one, "kept", { kind: "snapshot", body: "{}" });
    });
    await assert.rejects(store.atomically(async (inside) => {
      await inside.put(one, "ada", entry("dropped"));
      await inside.putContent(one, "kept", { kind: "snapshot", body: '{"changed":true}' });
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.deepEqual((await store.list(one, "ada")).map((file) => file.id), ["kept"]);
    assert.equal((await store.content(one, "kept"))?.body, "{}");
  });
}
