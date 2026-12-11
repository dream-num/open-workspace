import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultTeamDriveSettings } from "@open-workspace/core/team-drives";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { FilesRepository, StoredUpload } from "./repository.ts";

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

  test(`${name}: first-day checklist owners page past withdrawals in the selected organization`, async () => {
    const store = await make();
    for (const [workspace, owner] of [[one, "dee"], [one, "bert"], [two, "ben"], [one, "cat"], [one, "ada"]]) {
      await store.claimFirstDayPair(workspace, owner, { guide: `${workspace}-${owner}-doc`, checklist: `${workspace}-${owner}-sheet` });
    }
    await store.withdrawFirstDay(one, "bert");
    const first = await store.firstDayOwners(one, "", 2);
    assert.deepEqual(first, ["ada", "cat"]);
    assert.deepEqual(await store.firstDayOwners(one, first[1], 2), ["dee"]);
    assert.deepEqual(await store.firstDayOwners(one, "dee", 2), []);
    assert.deepEqual(await store.firstDayOwners(two, "", 2), ["ben"]);
  });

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

  test(`${name}: where a mounted file is kept is written once and no later change of the entry touches it`, async () => {
    const store = await make();
    const source = { provider: "nextcloud", id: "4711", path: "Reports/Q3.xlsx" };
    await store.put(one, "ada", entry("m1", { kind: "sheet", source }));
    await store.put(one, "ada", entry("a1", { kind: "sheet" }));
    assert.deepEqual((await store.catalog(one)).map((file) => [file.id, file.source]).sort(), [["a1", undefined], ["m1", source]]);
    assert.deepEqual((await store.list(one, "ada")).find((file) => file.id === "m1")?.source, source);
    // A rename, as any change stores it, with the source left out, changed or added: the entry keeps what it had.
    await store.put(one, "ada", entry("m1", { kind: "sheet", name: "Renamed" }));
    await store.put(one, "ada", entry("m1", { kind: "sheet", name: "Renamed", source: { provider: "nextcloud", id: "1", path: "Someone else's.xlsx" } }));
    await store.put(one, "ada", entry("a1", { kind: "sheet", source }));
    const after = await store.catalog(one);
    assert.deepEqual(after.find((file) => file.id === "m1")?.source, source);
    assert.equal(after.find((file) => file.id === "m1")?.name, "Renamed");
    assert.equal(after.find((file) => file.id === "a1")?.source, undefined, "a file of the workspace's own does not become a mount");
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
    const largeBatch = Array.from({ length: 35_000 }, (_, index) => `unreferenced.${index}`);
    assert.deepEqual(await store.referencedBlobs([...largeBatch, "u1.k1", "u2"]), ["u1.k1", "u2"]);
    await store.putContent(one, "u1", { ...stored, blob: "u1.k2" });
    assert.deepEqual(await store.referencedBlobs(["u1.k1", "u1.k2"]), ["u1.k2"]);
    await store.remove(one, ["u1"]);
    assert.deepEqual(await store.referencedBlobs(["u1.k2"]), []);
    assert.deepEqual(await store.referencedBlobs([]), []);
  });

  test(`${name}: a part is its file's, written once under its name, named among the kept bytes, and goes with the file (OD1)`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("p1", { kind: "doc" }));
    await store.put(one, "ada", entry("p2", { kind: "doc" }));
    await store.put(two, "grace", entry("pg", { kind: "doc" }));
    const hash = (digit: string) => digit.repeat(64);
    const picture = { fileId: "p1", name: hash("a"), sha256: hash("a"), size: 5, mediaType: "image/png", fileName: "logo.png", blob: "p1.k1", createdBy: "ada", createdAt: 20 };
    assert.deepEqual(await store.parts(one, "p1"), []);
    assert.equal(await store.part(one, "p1", hash("a")), undefined);
    assert.deepEqual(await store.partTotals(one, "p1"), { count: 0, bytes: 0 });
    assert.equal(await store.putPart(one, picture), true);
    assert.deepEqual(plain(await store.part(one, "p1", hash("a"))), picture);
    // Written once: the name again changes nothing, whatever comes with it.
    assert.equal(await store.putPart(one, { ...picture, sha256: hash("f"), size: 9, blob: "p1.other", createdBy: "grace", createdAt: 99 }), false);
    assert.deepEqual(plain(await store.part(one, "p1", hash("a"))), picture);
    // A name a module gave, without a file name; sizes beyond 32 bits are kept as they are.
    const named = { fileId: "p1", name: "4f0d9d0c-6d6b-4c53-9a0e-3d2f6f0a8a11", sha256: hash("b"), size: 5_000_000_000, mediaType: "application/octet-stream", blob: "p1.k2", createdBy: "ada", createdAt: 10 };
    assert.equal(await store.putPart(one, named), true);
    assert.deepEqual(plain(await store.part(one, "p1", named.name)), named);
    // The oldest first, then by name.
    const later = { ...picture, name: hash("0"), sha256: hash("0"), blob: "p1.k3", fileName: undefined };
    assert.equal(await store.putPart(one, later), true);
    assert.deepEqual((await store.parts(one, "p1")).map((part) => part.name), [named.name, hash("0"), hash("a")]);
    assert.deepEqual(await store.partTotals(one, "p1"), { count: 3, bytes: 5_000_000_010 });
    // The same name in another file is another part, with bytes of its own.
    assert.equal(await store.putPart(one, { ...picture, fileId: "p2", blob: "p2.k1" }), true);
    assert.deepEqual(await store.partSizes(one), { p1: 5_000_000_010, p2: 5 });
    assert.deepEqual(await store.partSizes(two), {});
    // A part stays in its organization: another one neither reads it nor adds to the file.
    assert.deepEqual(await store.parts(two, "p1"), []);
    assert.equal(await store.part(two, "p1", hash("a")), undefined);
    assert.deepEqual(await store.partTotals(two, "p1"), { count: 0, bytes: 0 });
    assert.equal(await store.putPart(two, { ...picture, name: hash("c"), blob: "forged.k1" }), false);
    assert.equal(await store.putPart(one, { ...picture, fileId: "no-such-file", blob: "none.k1" }), false);
    assert.equal(await store.putPart(two, { ...picture, fileId: "pg", blob: "pg.k1" }), true);
    // The cleanup of the store of bytes keeps what a part names, as it keeps what content names.
    assert.deepEqual((await store.referencedBlobs(["p1.k1", "p1.k2", "p1.k3", "p2.k1", "pg.k1", "p1.other", "forged.k1", "none.k1"])).sort(), ["p1.k1", "p1.k2", "p1.k3", "p2.k1", "pg.k1"]);
    // A part added in a change that fails is not added.
    await assert.rejects(store.atomically(async (inside) => {
      assert.equal(await inside.putPart(one, { ...picture, name: hash("d"), blob: "p1.k4" }), true);
      assert.equal((await inside.parts(one, "p1")).length, 4);
      throw new Error("the change failed");
    }), /the change failed/);
    assert.equal(await store.part(one, "p1", hash("d")), undefined);
    assert.deepEqual(await store.referencedBlobs(["p1.k4"]), []);
    // Parts go with their file, and only with it.
    await store.remove(two, ["p1"]);
    assert.equal((await store.parts(one, "p1")).length, 3, "another organization does not remove them");
    await store.remove(one, ["p1"]);
    assert.deepEqual(await store.parts(one, "p1"), []);
    assert.deepEqual(await store.partSizes(one), { p2: 5 });
    assert.deepEqual((await store.referencedBlobs(["p1.k1", "p1.k2", "p1.k3", "p2.k1", "pg.k1"])).sort(), ["p2.k1", "pg.k1"]);
  });

  test(`${name}: a file's content declares the parts it uses, a part no kept version names is marked, and marked parts are found and removed (OD2)`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("d1", { kind: "doc" }));
    await store.put(one, "ada", entry("d2", { kind: "doc" }));
    await store.put(two, "grace", entry("dg", { kind: "doc" }));
    const hash = (digit: string) => digit.repeat(64);
    const part = (fileId: string, digit: string, createdAt: number) =>
      ({ fileId, name: hash(digit), sha256: hash(digit), size: 5, mediaType: "image/png", blob: `${fileId}.${digit}`, createdBy: "ada", createdAt });
    for (const [digit, at] of [["a", 10], ["b", 11], ["c", 12]] as const) assert.equal(await store.putPart(one, part("d1", digit, at)), true);
    assert.equal(await store.putPart(one, part("d2", "a", 10)), true);
    assert.equal(await store.putPart(two, part("dg", "a", 10)), true);
    const marks = async (workspace: string, fileId: string) => Object.fromEntries((await store.parts(workspace, fileId)).map((entry) => [entry.name[0], entry.unusedSince]));

    // A file that never declared is never judged: nothing is marked, whatever is asked.
    assert.equal(await store.partDeclaration(one, "d1"), undefined);
    assert.deepEqual(await store.partUses(one, "d1"), []);
    await store.markUnusedParts(one, "d1", 100);
    assert.deepEqual(await marks(one, "d1"), { a: undefined, b: undefined, c: undefined });
    assert.deepEqual(await store.workspacesWithUnusedParts(), []);

    // The first declaration: revision 50 names a and b, and a name the file has no part for.
    const declared = { fileId: "d1", revision: 50, keptFrom: 50, keepsVersions: false, declaredBy: "ada", declaredAt: 100 };
    await store.putPartDeclaration(one, declared);
    await store.usePartNames(one, "d1", 50, [hash("a"), hash("b"), "source", hash("a")]);
    assert.deepEqual(plain(await store.partDeclaration(one, "d1")), declared);
    assert.deepEqual(await store.partUses(one, "d1"), [{ name: hash("a"), revision: 50 }, { name: hash("b"), revision: 50 }, { name: "source", revision: 50 }]);
    await store.markUnusedParts(one, "d1", 100);
    assert.deepEqual(await marks(one, "d1"), { a: undefined, b: undefined, c: 100 });
    // A mark is not moved by asking again, unless it is asked to be.
    await store.markUnusedParts(one, "d1", 200);
    assert.deepEqual(await marks(one, "d1"), { a: undefined, b: undefined, c: 100 });
    await store.markUnusedParts(one, "d1", 300, true);
    assert.deepEqual(await marks(one, "d1"), { a: undefined, b: undefined, c: 300 });
    // Naming a marked part marks it anew, and never marks a part a version names.
    await store.markUnusedParts(one, "d1", 350, [hash("c"), hash("a"), "no-such-part"]);
    assert.deepEqual(await marks(one, "d1"), { a: undefined, b: undefined, c: 350 });
    await store.markUnusedParts(one, "d1", 300, true);

    // A later version names b and c, the earlier one being kept: a name keeps the latest revision that names it.
    await store.putPartDeclaration(one, { ...declared, revision: 60, keepsVersions: true, declaredAt: 400 });
    await store.usePartNames(one, "d1", 60, [hash("b"), hash("c")]);
    assert.deepEqual(plain(await store.partDeclaration(one, "d1")), { ...declared, revision: 60, keepsVersions: true, declaredAt: 400 });
    assert.deepEqual(await store.partUses(one, "d1"), [{ name: hash("a"), revision: 50 }, { name: hash("b"), revision: 60 }, { name: hash("c"), revision: 60 }, { name: "source", revision: 50 }]);
    // An earlier revision never takes a name back.
    await store.usePartNames(one, "d1", 55, [hash("b")]);
    assert.equal((await store.partUses(one, "d1")).find((use) => use.name === hash("b"))?.revision, 60);
    await store.markUnusedParts(one, "d1", 400);
    assert.deepEqual(await marks(one, "d1"), { a: undefined, b: undefined, c: undefined }, "a part named again loses its mark");

    // The versions before 60 are no longer kept: what only they named is unused from now.
    await store.releasePartUses(one, "d1", 60);
    assert.deepEqual(await store.partUses(one, "d1"), [{ name: hash("b"), revision: 60 }, { name: hash("c"), revision: 60 }]);
    await store.markUnusedParts(one, "d1", 500);
    assert.deepEqual(await marks(one, "d1"), { a: 500, b: undefined, c: undefined });

    // Marked parts are found by organization and by file, up to a time, in pages, in files whose declaration is their
    // content's.
    await store.put(one, "ada", entry("d1", { kind: "doc", savedAt: 60 }));
    await store.put(one, "ada", entry("d2", { kind: "doc", savedAt: 70 }));
    await store.put(two, "grace", entry("dg", { kind: "doc", savedAt: 70 }));
    await store.putPartDeclaration(one, { fileId: "d2", revision: 70, keptFrom: 70, keepsVersions: false, declaredBy: "ada", declaredAt: 600 });
    await store.markUnusedParts(one, "d2", 600);
    await store.putPartDeclaration(two, { fileId: "dg", revision: 70, keptFrom: 70, keepsVersions: false, declaredBy: "grace", declaredAt: 700 });
    await store.markUnusedParts(two, "dg", 700);
    assert.deepEqual(await store.workspacesWithUnusedParts(), [one, two].sort());
    assert.deepEqual(await store.filesWithUnusedParts(one, 499, 10), []);
    assert.deepEqual(await store.filesWithUnusedParts(one, 500, 10), ["d1"]);
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 10), ["d1", "d2"]);
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 1), ["d1"]);
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 1, "d1"), ["d2"]);
    assert.deepEqual(await store.filesWithUnusedParts(two, 700, 10), ["dg"]);
    // A file that cannot be judged now is not found, so that a pass does not visit it for ever: its content saved
    // since without a declaration, in Trash, a draft kept of it, or locked.
    await store.put(one, "ada", entry("d2", { kind: "doc", savedAt: 71 }));
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 10), ["d1"]);
    await store.put(one, "ada", entry("d2", { kind: "doc", savedAt: 70 }));
    await store.put(one, "ada", entry("d1", { kind: "doc", savedAt: 60, trashedAt: 65 }));
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 10), ["d2"]);
    await store.put(one, "ada", entry("d1", { kind: "doc", savedAt: 60 }));
    await store.putDraft(one, { fileId: "d2", owner: "grace", body: "{}", preview: "", reason: "conflict", keptAt: 80 });
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 10), ["d1"]);
    await store.removeDraft(one, "d2", "grace");
    await store.putFileLock(one, { fileId: "d1", locked: true, lockedBy: "ada", lockedAt: 90, lockReason: "manual" });
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 10), ["d2"]);
    await store.putFileLock(one, { fileId: "d1", locked: false });
    assert.deepEqual(await store.filesWithUnusedParts(one, 600, 10), ["d1", "d2"]);

    // An organization neither declares for, marks nor removes from another's file.
    await store.putPartDeclaration(two, { ...declared, declaredBy: "grace" });
    await store.usePartNames(two, "d1", 99, [hash("a")]);
    await store.releasePartUses(two, "d1", 1000);
    await store.markUnusedParts(two, "d1", 900, true);
    assert.deepEqual(await store.removeParts(two, "d1", [hash("a")]), []);
    assert.equal(await store.partDeclaration(two, "d1"), undefined);
    assert.deepEqual(await store.partUses(two, "d1"), []);
    assert.equal((await store.partDeclaration(one, "d1"))?.revision, 60);
    assert.deepEqual(await marks(one, "d1"), { a: 500, b: undefined, c: undefined });

    // A removal that fails removes nothing.
    await assert.rejects(store.atomically(async (inside) => {
      assert.equal((await inside.removeParts(one, "d1", [hash("a")])).length, 1);
      throw new Error("the change failed");
    }), /the change failed/);
    assert.equal((await store.parts(one, "d1")).length, 3);
    // Removing answers the parts that were there, and their bytes are no longer named.
    const removed = await store.removeParts(one, "d1", [hash("a"), hash("a"), "no-such-part"]);
    assert.deepEqual(removed.map((entry) => [entry.name, entry.blob, entry.unusedSince]), [[hash("a"), "d1.a", 500]]);
    assert.deepEqual((await store.parts(one, "d1")).map((entry) => entry.name), [hash("b"), hash("c")]);
    assert.deepEqual(await store.partTotals(one, "d1"), { count: 2, bytes: 10 });
    assert.deepEqual((await store.referencedBlobs(["d1.a", "d1.b", "d1.c"])).sort(), ["d1.b", "d1.c"]);
    assert.deepEqual(await store.removeParts(one, "d1", []), []);

    // What a file declared goes with the file.
    await store.remove(one, ["d1"]);
    assert.equal(await store.partDeclaration(one, "d1"), undefined);
    assert.deepEqual(await store.partUses(one, "d1"), []);
    await store.put(one, "ada", entry("d1", { kind: "doc" }));
    assert.equal(await store.partDeclaration(one, "d1"), undefined, "a file made anew under the id has declared nothing");
    assert.deepEqual(await store.partUses(one, "d1"), []);
  });

  test(`${name}: an upload folder is a person's, by app and place, claimed once and replaced only as it was read (OD3)`, async () => {
    const store = await make();
    assert.equal(await store.uploadFolder(one, "ada", "chat", "c1"), undefined);
    assert.equal(await store.claimUploadFolder(one, "ada", "chat", "", "top"), true);
    assert.equal(await store.claimUploadFolder(one, "ada", "chat", "c1", "f1"), true);
    // A second claim of a place that has one loses, and reads the first.
    assert.equal(await store.claimUploadFolder(one, "ada", "chat", "c1", "f2"), false);
    assert.equal(await store.uploadFolder(one, "ada", "chat", "c1"), "f1");
    assert.equal(await store.uploadFolder(one, "ada", "chat", ""), "top");
    // A replacement wins only over the folder it read.
    assert.equal(await store.claimUploadFolder(one, "ada", "chat", "c1", "f3", "stale"), false);
    assert.equal(await store.claimUploadFolder(one, "ada", "chat", "c1", "f3", "f1"), true);
    assert.equal(await store.uploadFolder(one, "ada", "chat", "c1"), "f3");
    // Another person, another app and another organization each have their own.
    assert.equal(await store.uploadFolder(one, "grace", "chat", "c1"), undefined);
    assert.equal(await store.uploadFolder(one, "ada", "mail", "c1"), undefined);
    assert.equal(await store.uploadFolder(two, "ada", "chat", "c1"), undefined);
    // A claim in a change that fails is not kept.
    await assert.rejects(store.atomically(async (inside) => {
      assert.equal(await inside.claimUploadFolder(one, "ada", "mail", "m1", "fm"), true);
      throw new Error("the change failed");
    }), /the change failed/);
    assert.equal(await store.uploadFolder(one, "ada", "mail", "m1"), undefined);
  });

  test(`${name}: where a file was sent is its file's, counted per app, place and sender, and goes with the file (OD3)`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("s1", { kind: "doc" }));
    await store.put(two, "grace", entry("sg", { kind: "doc" }));
    assert.deepEqual(await store.sentPlaces(one, "s1"), []);
    assert.equal(await store.recordSent(one, "s1", { app: "chat", place: "c1", resource: "chat.conversation", name: "Launch", by: "ada", at: 10 }), true);
    assert.equal(await store.recordSent(one, "s1", { app: "chat", place: "c1", resource: "chat.conversation", by: "ada", at: 30 }), true);
    assert.equal(await store.recordSent(one, "s1", { app: "chat", place: "c1", resource: "chat.conversation", name: "Launch day", by: "ada", at: 20 }), true);
    assert.equal(await store.recordSent(one, "s1", { app: "mail", place: "ada@example.com", resource: "mail.mailbox", by: "grace", at: 5_000_000_000_000 }), true);
    assert.deepEqual(plain(await store.sentPlaces(one, "s1")), [
      { fileId: "s1", app: "mail", place: "ada@example.com", resource: "mail.mailbox", by: "grace", firstAt: 5_000_000_000_000, lastAt: 5_000_000_000_000, times: 1 },
      { fileId: "s1", app: "chat", place: "c1", resource: "chat.conversation", name: "Launch day", by: "ada", firstAt: 10, lastAt: 30, times: 3 },
    ]);
    // Nothing is recorded on a file of another organization, or none, and another organization reads nothing.
    assert.equal(await store.recordSent(two, "s1", { app: "chat", place: "c9", resource: "chat.conversation", by: "grace", at: 1 }), false);
    assert.equal(await store.recordSent(one, "no-such-file", { app: "chat", place: "c9", resource: "chat.conversation", by: "ada", at: 1 }), false);
    assert.deepEqual(await store.sentPlaces(two, "s1"), []);
    assert.equal(await store.recordSent(two, "sg", { app: "chat", place: "c9", resource: "chat.conversation", by: "grace", at: 1 }), true);
    // A record made in a change that fails is not kept.
    await assert.rejects(store.atomically(async (inside) => {
      assert.equal(await inside.recordSent(one, "s1", { app: "copilot", place: "r1", resource: "copilot.session", by: "ada", at: 40 }), true);
      throw new Error("the change failed");
    }), /the change failed/);
    assert.equal((await store.sentPlaces(one, "s1")).length, 2);
    // The records go with their file.
    await store.remove(one, ["s1"]);
    assert.deepEqual(await store.sentPlaces(one, "s1"), []);
    assert.equal((await store.sentPlaces(two, "sg")).length, 1);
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

  test(`${name}: a resumable upload is its caller's, held by one writer at a time, and finished once (K4)`, async () => {
    const store = await make();
    const now = 1_800_000_000_000;
    const upload: StoredUpload = {
      id: "up-1", workspace: one, owner: "ada", fileId: "new-file", size: 3_000_000_000, sha256: "a".repeat(64), received: 0,
      entry: { kind: "upload", name: "Survey.mp4", parentId: null, mediaType: "video/mp4" },
      pending: { key: "new-file.k1", offset: 0, store: { id: "pending-1", upload: "s3-upload" } }, createdAt: now, expiresAt: now + 1000,
    };
    await store.putUpload(upload);
    await store.putUpload({ ...upload, id: "up-2", workspace: two, owner: "grace", fileId: "other-file", entry: undefined, expiresAt: now + 5000 });
    assert.deepEqual(plain(await store.upload(one, "up-1")), plain(upload));
    // An upload is found in its own organization only.
    assert.equal(await store.upload(two, "up-1"), undefined);
    assert.equal((await store.upload(two, "up-2"))?.entry, undefined);

    // One writer at a time, until its time runs out; the holder renews.
    assert.equal(await store.claimUpload(one, "up-1", "w1", now, now + 60), true);
    assert.equal(await store.claimUpload(one, "up-1", "w2", now + 10, now + 70), false);
    assert.equal(await store.claimUpload(two, "up-1", "w2", now + 100, now + 160), false);
    assert.equal(await store.claimUpload(one, "up-1", "w1", now + 30, now + 90), true);
    assert.equal(await store.claimUpload(one, "up-1", "w2", now + 80, now + 140), false);
    assert.equal(await store.claimUpload(one, "up-1", "w2", now + 90, now + 150), true);
    // The writer that lost it records nothing.
    const kept = { received: 8_388_608, pending: { ...upload.pending, offset: 8_388_608 } };
    assert.equal(await store.recordUpload(one, "up-1", "w1", kept), false);
    assert.equal(await store.recordUpload(one, "up-1", "w2", kept), true);
    const recorded = await store.upload(one, "up-1");
    assert.equal(recorded?.received, 8_388_608);
    assert.deepEqual(recorded?.pending, kept.pending);
    assert.equal(recorded?.writer, undefined);
    assert.equal(recorded?.writingUntil, undefined);

    // Finished once, by its holder.
    assert.equal(await store.finishUpload(one, "up-1", "w3", now + 200), false);
    assert.equal(await store.claimUpload(one, "up-1", "w3", now + 200, now + 260), true);
    assert.equal(await store.finishUpload(one, "up-1", "w3", now + 210), true);
    assert.equal(await store.finishUpload(one, "up-1", "w3", now + 220), false);
    assert.equal((await store.upload(one, "up-1"))?.finishedAt, now + 210);
    assert.equal((await store.upload(one, "up-1"))?.received, upload.size);
    assert.equal(await store.claimUpload(one, "up-1", "w4", now + 300, now + 360), false);

    // Expired ones are found across organizations, the oldest first, and removed in their own.
    const expired = (await store.expiredUploads(now + 10_000, 10)).filter((found) => found.id.startsWith("up-")).map((found) => found.id);
    assert.deepEqual(expired, ["up-1", "up-2"]);
    assert.deepEqual((await store.expiredUploads(now + 2000, 10)).filter((found) => found.id.startsWith("up-")).map((found) => found.id), ["up-1"]);
    await store.removeUpload(one, "up-2");
    assert.ok(await store.upload(two, "up-2"));
    await store.removeUpload(two, "up-2");
    await store.removeUpload(one, "up-1");
    assert.equal(await store.upload(one, "up-1"), undefined);
    assert.equal(await store.upload(two, "up-2"), undefined);
  });

  test(`${name}: an upload finished in a change that fails is not finished`, async () => {
    const store = await make();
    await store.putUpload({
      id: "up-atomic", workspace: one, owner: "ada", fileId: "f-atomic", size: 1, sha256: "b".repeat(64), received: 0,
      pending: { key: "f-atomic.k1", offset: 0, store: {} }, createdAt: 1, expiresAt: 2,
    });
    assert.equal(await store.claimUpload(one, "up-atomic", "w", 1, 100), true);
    await assert.rejects(store.atomically(async (inside) => {
      assert.equal(await inside.finishUpload(one, "up-atomic", "w", 5), true);
      throw new Error("the file moved");
    }), /the file moved/);
    assert.equal((await store.upload(one, "up-atomic"))?.finishedAt, undefined);
    await store.removeUpload(one, "up-atomic");
  });

  test(`${name}: a draft is its person's, one per file, replaced by a newer one, and goes with the file (EN1)`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("drafted", { kind: "sheet" }));
    await store.put(one, "ada", entry("drafted-2", { kind: "doc" }));
    await store.putDraft(one, { fileId: "drafted", owner: "ada", body: '{"a":1}', preview: "1", reason: "conflict", base: 5, keptAt: 10 });
    await store.putDraft(one, { fileId: "drafted", owner: "grace", body: '{"g":1}', preview: "", reason: "failed", keptAt: 11 });
    await store.putDraft(one, { fileId: "drafted-2", owner: "ada", body: "{}", preview: "", reason: "failed", keptAt: 12 });
    // A newer draft of the same person and file replaces theirs.
    await store.putDraft(one, { fileId: "drafted", owner: "ada", body: '{"a":2}', preview: "2", reason: "conflict", base: 6, keptAt: 13 });
    assert.deepEqual(plain(await store.draft(one, "drafted", "ada")), { fileId: "drafted", owner: "ada", body: '{"a":2}', preview: "2", reason: "conflict", base: 6, keptAt: 13 });
    assert.deepEqual((await store.drafts(one, "ada")).map((draft) => draft.fileId), ["drafted", "drafted-2"]);
    assert.equal(await store.draft(two, "drafted", "ada"), undefined);
    assert.deepEqual(await store.drafts(two, "ada"), []);
    // A file of another organization takes no draft.
    await assert.rejects(store.putDraft(two, { fileId: "drafted", owner: "ada", body: "{}", preview: "", reason: "failed", keptAt: 14 }));
    // Whether anyone keeps a draft of a file, which keeps its parts (OD2): one person's is enough, in its organization.
    assert.equal(await store.draftKept(one, "drafted-2"), true);
    assert.equal(await store.draftKept(two, "drafted-2"), false);
    // Every person's draft of one file, the oldest first, in its organization alone (OD2: the parts they use).
    assert.deepEqual((await store.fileDrafts(one, "drafted")).map((draft) => [draft.owner, draft.keptAt]), [["grace", 11], ["ada", 13]]);
    assert.deepEqual(await store.fileDrafts(two, "drafted"), []);
    assert.equal(await store.removeDraft(one, "drafted-2", "ada"), true);
    assert.equal(await store.removeDraft(one, "drafted-2", "ada"), false);
    assert.equal(await store.draftKept(one, "drafted-2"), false);
    assert.equal(await store.draftKept(one, "drafted"), true);
    // A draft kept in a change that fails is not kept.
    await assert.rejects(store.atomically(async (inside) => {
      await inside.removeDraft(one, "drafted", "grace");
      throw new Error("the copy failed");
    }), /the copy failed/);
    assert.ok(await store.draft(one, "drafted", "grace"));
    await store.remove(one, ["drafted", "drafted-2"]);
    assert.equal(await store.draft(one, "drafted", "ada"), undefined);
    assert.equal(await store.draft(one, "drafted", "grace"), undefined);
    assert.equal(await store.draftKept(one, "drafted"), false);
  });

  test(`${name}: organization classification label definitions and file label assignments are isolated and cascade on file delete (BP30)`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("labeled-1", { kind: "doc" }));
    await store.createLabelDefinition(one, {
      id: "lbl-1", name: "Confidentiality", description: "Sensitivity level", color: "red",
      fields: [{ id: "level", name: "Level", type: "selection", required: true, options: [{ id: "internal", label: "Internal" }, { id: "secret", label: "Secret" }] }],
      state: "active", version: 1, createdAt: 10, createdBy: "ada", updatedAt: 10, updatedBy: "ada",
    });
    assert.equal((await store.labelDefinitions(one)).length, 1);
    assert.equal((await store.labelDefinitions(two)).length, 0);
    assert.equal(await store.updateLabelDefinition(one, {
      id: "lbl-1", name: "Confidentiality", description: "Updated", color: "orange",
      fields: [{ id: "level", name: "Level", type: "selection", required: true, options: [{ id: "internal", label: "Internal" }, { id: "secret", label: "Secret" }] }],
      state: "active", version: 2, createdAt: 10, createdBy: "ada", updatedAt: 20, updatedBy: "ada",
    }, 99), false);
    assert.equal(await store.updateLabelDefinition(one, {
      id: "lbl-1", name: "Confidentiality", description: "Updated", color: "orange",
      fields: [{ id: "level", name: "Level", type: "selection", required: true, options: [{ id: "internal", label: "Internal" }, { id: "secret", label: "Secret" }] }],
      state: "active", version: 2, createdAt: 10, createdBy: "ada", updatedAt: 20, updatedBy: "ada",
    }, 1), true);
    assert.equal((await store.labelDefinition(one, "lbl-1"))?.version, 2);
    await store.putFileLabel(one, { fileId: "labeled-1", labelId: "lbl-1", values: { level: "secret" }, updatedAt: 30, updatedBy: "ada" });
    assert.deepEqual(plain(await store.fileLabels(one, "labeled-1")), [{ fileId: "labeled-1", labelId: "lbl-1", values: { level: "secret" }, updatedAt: 30, updatedBy: "ada" }]);
    assert.equal((await store.allFileLabels(one)).length, 1);
    assert.equal((await store.allFileLabels(two)).length, 0);
    await assert.rejects(store.putFileLabel(two, { fileId: "labeled-1", labelId: "lbl-1", values: {}, updatedAt: 31, updatedBy: "ada" }));
    assert.equal(await store.removeFileLabel(one, "labeled-1", "lbl-1"), true);
    assert.equal(await store.removeFileLabel(one, "labeled-1", "lbl-1"), false);
    await store.putFileLabel(one, { fileId: "labeled-1", labelId: "lbl-1", values: { level: "internal" }, updatedAt: 40, updatedBy: "ada" });
    await store.remove(one, ["labeled-1"]);
    assert.deepEqual(await store.fileLabels(one, "labeled-1"), []);
  });

  test(`${name}: file versions, locks, approvals, steps and history are isolated and cascade on file delete (BP55)`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("ap-file-1", { kind: "sheet" }));
    await store.put(one, "ada", entry("ap-file-2", { kind: "doc" }));

    await store.putFileVersion(one, {
      id: "ver-1", fileId: "ap-file-1", versionNumber: 1, contentRevision: 100,
      contentHash: "h1", size: 42, createdBy: "ada", createdAt: 100, note: "initial",
    });
    await store.putFileVersion(one, {
      id: "ver-2", fileId: "ap-file-1", versionNumber: 2, contentRevision: 200,
      contentHash: "h2", size: 84, createdBy: "ada", createdAt: 200,
    });
    assert.equal((await store.latestFileVersion(one, "ap-file-1"))?.versionNumber, 2);
    assert.deepEqual((await store.fileVersions(one, "ap-file-1")).map((v) => v.versionNumber), [1, 2]);
    assert.deepEqual(await store.fileVersions(two, "ap-file-1"), []);

    await store.putFileLock(one, {
      fileId: "ap-file-1", locked: true, lockedBy: "ada", lockedAt: 210,
      lockReason: "approved", lockedForApprovalId: "ap-1", note: "Approved",
    });
    assert.equal((await store.fileLock(one, "ap-file-1"))?.locked, true);
    assert.equal(await store.fileLock(two, "ap-file-1"), undefined);
    assert.deepEqual((await store.allLockedFiles(one)).map((l) => l.fileId), ["ap-file-1"]);

    await store.putFileApproval(one, {
      id: "ap-1", fileId: "ap-file-1", status: "pending", mode: "sequential",
      versionNumber: 2, versionId: "ver-2", contentRevision: 200, contentHash: "h2",
      requestedBy: "ada", message: "Please sign off", dueAt: 999,
      lockOnRequest: false, resetCount: 0, createdAt: 205, updatedAt: 205,
    });
    await store.putFileApprovalStep(one, {
      id: "st-1", approvalId: "ap-1", stepOrder: 0, targetKind: "user", targetId: "grace",
      targetLabel: "Grace", requireAll: false, resolvedUserIds: ["grace"],
      decision: "pending", requestId: "req-1", memberDecisions: [],
    });
    await store.putFileApprovalStep(one, {
      id: "st-2", approvalId: "ap-1", stepOrder: 1, targetKind: "user", targetId: "linus",
      targetLabel: "Linus", requireAll: false, resolvedUserIds: ["linus"],
      decision: "pending", memberDecisions: [],
    });
    await store.addFileApprovalHistory(one, {
      id: "hist-1", approvalId: "ap-1", fileId: "ap-file-1", versionNumber: 2,
      eventKind: "requested", actorId: "ada", detail: { mode: "sequential" }, createdAt: 205,
    });

    assert.equal((await store.fileApproval(one, "ap-1"))?.versionNumber, 2);
    assert.equal(await store.fileApproval(two, "ap-1"), undefined);
    assert.equal((await store.fileApprovals(one, { fileId: "ap-file-1", status: "pending" })).length, 1);
    assert.deepEqual((await store.fileApprovalSteps(one, "ap-1")).map((s) => s.id), ["st-1", "st-2"]);
    assert.equal((await store.allFileApprovalSteps(one, ["ap-1"])).length, 2);
    assert.deepEqual(await store.allFileApprovalSteps(two, ["ap-1"]), []);
    assert.equal((await store.fileApprovalHistory(one, { fileId: "ap-file-1" })).length, 1);
    assert.equal((await store.fileApprovalHistory(one, { approvalId: "ap-1" })).length, 1);

    // Updating approval & step persists and stays isolated to workspace `one`.
    await store.putFileApproval(one, {
      id: "ap-1", fileId: "ap-file-1", status: "approved", mode: "sequential",
      versionNumber: 2, versionId: "ver-2", contentRevision: 200,
      requestedBy: "ada", lockOnRequest: false, resetCount: 1,
      approvalSummary: "Approved by Grace, Linus on 2026-12-06, version 2",
      createdAt: 205, updatedAt: 250, completedAt: 250,
    });
    await store.putFileApprovalStep(one, {
      id: "st-1", approvalId: "ap-1", stepOrder: 0, targetKind: "user", targetId: "grace",
      targetLabel: "Grace", requireAll: false, resolvedUserIds: ["grace"],
      decision: "approved", comment: "LGTM", decidedBy: "grace", decidedAt: 220,
      memberDecisions: [{ userId: "grace", decision: "approved", comment: "LGTM", decidedAt: 220 }],
    });
    assert.equal((await store.fileApproval(one, "ap-1"))?.status, "approved");
    assert.equal((await store.fileApprovalSteps(one, "ap-1"))[0].memberDecisions[0].comment, "LGTM");

    // Collation parity across memory, SQLite, and PostgreSQL (C / binary codepoint ordering: "A" < "B" < "a").
    await store.put(one, "ada", entry("ap-file-A", { kind: "doc" }));
    await store.put(one, "ada", entry("ap-file-a", { kind: "doc" }));
    await store.put(one, "ada", entry("ap-file-B", { kind: "doc" }));
    for (const fid of ["ap-file-a", "ap-file-B", "ap-file-A"]) {
      await store.putFileLock(one, { fileId: fid, locked: true, lockedBy: "ada", lockedAt: 300, lockReason: "manual" });
    }
    assert.deepEqual(
      (await store.allLockedFiles(one)).map((l) => l.fileId),
      ["ap-file-1", "ap-file-A", "ap-file-B", "ap-file-a"],
    );
    for (const aid of ["ap-a", "ap-B", "ap-A"]) {
      await store.putFileApproval(one, {
        id: aid, fileId: "ap-file-2", status: "pending", mode: "parallel",
        versionNumber: 1, versionId: "ver-x", contentRevision: 10,
        requestedBy: "ada", lockOnRequest: false, resetCount: 0, createdAt: 500, updatedAt: 500,
      });
      await store.putFileApprovalStep(one, {
        id: `step-${aid}`, approvalId: aid, stepOrder: 0, targetKind: "user", targetId: "grace",
        requireAll: false, resolvedUserIds: ["grace"], decision: "pending", memberDecisions: [],
      });
      await store.addFileApprovalHistory(one, {
        id: `hist-${aid}`, approvalId: aid, fileId: "ap-file-2", versionNumber: 1,
        eventKind: "requested", actorId: "ada", createdAt: 500,
      });
    }
    assert.deepEqual(
      (await store.fileApprovals(one, { fileId: "ap-file-2" })).map((a) => a.id),
      ["ap-a", "ap-B", "ap-A"],
    );
    assert.deepEqual(
      (await store.allFileApprovalSteps(one, ["ap-a", "ap-B", "ap-A"])).map((s) => s.approvalId),
      ["ap-A", "ap-B", "ap-a"],
    );
    assert.deepEqual(
      (await store.fileApprovalHistory(one, { fileId: "ap-file-2" })).map((h) => h.id),
      ["hist-ap-A", "hist-ap-B", "hist-ap-a"],
    );

    // Removing the file cascades versions, locks, approvals, steps, and history.
    await store.remove(one, ["ap-file-1"]);
    assert.deepEqual(await store.fileVersions(one, "ap-file-1"), []);
    assert.equal(await store.fileLock(one, "ap-file-1"), undefined);
    assert.equal(await store.fileApproval(one, "ap-1"), undefined);
    assert.deepEqual(await store.fileApprovalSteps(one, "ap-1"), []);
    assert.deepEqual(await store.fileApprovalHistory(one, { fileId: "ap-file-1" }), []);
  });
}
