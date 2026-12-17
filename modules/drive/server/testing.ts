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
    assert.deepEqual((await store.catalog(one, ["a1"])).map(file => file.id), ["a1"]);
    assert.deepEqual(await store.catalog(two, ["a1"]), []);
    await store.put(one, "ada", entry("a1", { parentId: "g1" }));
    assert.deepEqual((await store.catalog(one, ["a1"])).map(file => file.id).sort(), ["a1", "g1"]);
    if (store.catalogForReader) {
      await store.put(one, "grace", entry("top", { kind: "doc" }));
      await store.put(one, "grace", entry("g1", { parentId: "top" }));
      await store.put(one, "grace", entry("leaf", { kind: "doc" }));
      const listed = async (shared: string[]) => (await store.catalogForReader!(one, "ada", shared)).map(file => file.id).sort();
      assert.deepEqual(await listed([]), ["a1", "g1", "top"]);
      assert.deepEqual(await listed(["leaf"]), ["a1", "g1", "leaf", "top"]);
      await store.put(one, "grace", entry("sibling", { parentId: "g1" }));
      await store.put(one, "grace", entry("nested", { kind: "doc", parentId: "sibling" }));
      await store.put(two, "grace", entry("other", { parentId: "sibling" }));
      assert.deepEqual(await listed([]), ["a1", "g1", "top"], "the ancestor of my file does not add its other children");
      assert.deepEqual(await listed(["g1"]), ["a1", "g1", "nested", "sibling", "top"]);
      assert.deepEqual(await store.catalogForReader(two, "ada", ["leaf"]), []);
      await store.put(one, "grace", entry("top", { parentId: "g1" }));
      assert.deepEqual(await listed([]), ["a1", "g1", "top"]);
      assert.deepEqual(await listed(["top"]), ["a1", "g1", "nested", "sibling", "top"]);
      await store.put(one, "grace", entry("team", { kind: "project" }));
      await store.put(one, "grace", entry("teamDoc", { kind: "doc", parentId: "team" }));
      assert.deepEqual(await listed([]), ["a1", "g1", "team", "teamDoc", "top"]);
    }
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
    assert.deepEqual(await store.marks(one, "ada", ["a1", "a1"]), { a1: { starred: true, openedAt: 7 } });
    assert.deepEqual(await store.marks(one, "ada", ["missing"]), {});
    assert.deepEqual(await store.marks(one, "grace", []), {});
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

  test(`${name}: parts of a file are freed by name, in its organization, whole or not at all, and go back or go for good (OD2)`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("d1", { kind: "doc" }));
    await store.put(one, "ada", entry("d2", { kind: "doc" }));
    const hash = (digit: string) => digit.repeat(64);
    const part = (digit: string, at: number, file = "d1") => ({ fileId: file, name: hash(digit), sha256: hash(digit), size: 5, mediaType: "image/png", blob: `${file}.${digit}`, createdBy: "ada", createdAt: at });
    for (const [digit, at] of [["a", 30], ["b", 10], ["c", 20], ["d", 40]] as const) await store.putPart(one, part(digit, at));
    await store.putPart(one, part("a", 30, "d2"));

    // Bytes handed in again are noted on the part, in its organization alone.
    await store.offerPart(two, "d1", hash("b"), 99);
    assert.equal((await store.part(one, "d1", hash("b")))?.offeredAt, undefined);
    await store.offerPart(one, "d1", hash("b"), 50);
    assert.deepEqual(plain(await store.part(one, "d1", hash("b"))), { ...part("b", 10), offeredAt: 50 });

    // Another organization frees nothing of the file, and a freeing that fails frees nothing.
    assert.deepEqual(await store.freeParts(two, "d1", [hash("a")], "grace", 100), []);
    await assert.rejects(store.atomically(async (inside) => {
      assert.equal((await inside.freeParts(one, "d1", [hash("a")], "ada", 100)).length, 1);
      throw new Error("the change failed");
    }), /the change failed/);
    assert.equal((await store.parts(one, "d1")).length, 4);
    assert.deepEqual(await store.freedParts(one, "d1"), []);

    // It answers the parts that were there, the oldest first. They are no parts any more; their bytes are still named.
    const taken = await store.freeParts(one, "d1", [hash("a"), hash("a"), hash("b"), hash("c"), "no-such-part"], "ada", 100);
    assert.deepEqual(taken.map(plain), [{ ...part("b", 10), offeredAt: 50 }, part("c", 20), part("a", 30)]);
    assert.deepEqual((await store.parts(one, "d1")).map((row) => row.name), [hash("d")]);
    assert.deepEqual(await store.partTotals(one, "d1"), { count: 1, bytes: 5 });
    assert.deepEqual(await store.partSizes(one), { d1: 5, d2: 5 });
    assert.deepEqual((await store.freedParts(one, "d1")).map((row) => [row.name, row.blob, row.freedBy, row.freedAt]),
      [[hash("b"), "d1.b", "ada", 100], [hash("c"), "d1.c", "ada", 100], [hash("a"), "d1.a", "ada", 100]]);
    assert.equal(await store.freedPart(two, "d1", hash("a")), undefined);
    assert.equal(await store.freedPart(one, "d2", hash("a")), undefined);
    assert.deepEqual((await store.referencedBlobs(["d1.a", "d1.b", "d1.c", "d1.d"])).sort(), ["d1.a", "d1.b", "d1.c", "d1.d"]);
    assert.deepEqual(await store.unsettledFrees(100, 10), []);
    assert.deepEqual(await store.unsettledFrees(101, 10), [{ workspace: one, fileId: "d1" }]);

    // One goes back as it was, one went into the file anew meanwhile, and one is gone for good.
    assert.equal(await store.putPart(one, { ...part("c", 120), blob: "d1.c2", offeredAt: 120 }), true);
    assert.deepEqual(await store.settleFreedParts(two, "d1", [hash("a")], []), { back: [], gone: [], released: [] });
    const settled = await store.settleFreedParts(one, "d1", [hash("a"), hash("b"), hash("c")], [hash("b"), hash("c")]);
    assert.deepEqual({ back: settled.back.map(plain), gone: settled.gone.map(plain), released: [...settled.released].sort() },
      { back: [{ ...part("b", 10), offeredAt: 50 }], gone: [part("a", 30)], released: ["d1.a", "d1.c"] });
    assert.deepEqual((await store.parts(one, "d1")).map((row) => [row.name, row.blob]), [[hash("b"), "d1.b"], [hash("d"), "d1.d"], [hash("c"), "d1.c2"]]);
    assert.deepEqual((await store.referencedBlobs(["d1.a", "d1.b", "d1.c", "d1.c2"])).sort(), ["d1.b", "d1.c2"]);
    // What was freed stays known without its bytes, and is settled once.
    assert.deepEqual(plain(await store.freedPart(one, "d1", hash("a"))), { ...plain({ ...part("a", 30), blob: undefined }), freedBy: "ada", freedAt: 100 });
    assert.equal(await store.freedPart(one, "d1", hash("b")), undefined);
    assert.deepEqual(await store.unsettledFrees(1000, 10), []);
    assert.deepEqual(await store.settleFreedParts(one, "d1", [hash("a")], [hash("a")]), { back: [], gone: [], released: [] });

    // The same name is added again and freed again: what went last is what is known.
    assert.equal(await store.putPart(one, { ...part("a", 200), blob: "d1.a2" }), true);
    assert.equal((await store.freeParts(one, "d1", [hash("a")], "grace", 300)).length, 1);
    const again = await store.freedPart(one, "d1", hash("a"));
    assert.deepEqual([again?.blob, again?.createdAt, again?.freedBy, again?.freedAt], ["d1.a2", 200, "grace", 300]);
    assert.deepEqual(await store.freeParts(one, "d1", [], "ada", 400), []);
    // Freed parts go with their file, and their bytes are named no more.
    await store.remove(one, ["d1"]);
    assert.deepEqual(await store.freedParts(one, "d1"), []);
    assert.deepEqual(await store.referencedBlobs(["d1.a2"]), []);
    assert.deepEqual(await store.unsettledFrees(1000, 10), []);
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
    // Every person's draft of one file, the oldest first, in its organization alone (OD2: the parts they use).
    assert.deepEqual((await store.fileDrafts(one, "drafted")).map((draft) => [draft.owner, draft.keptAt]), [["grace", 11], ["ada", 13]]);
    assert.deepEqual(await store.fileDrafts(two, "drafted"), []);
    assert.equal(await store.removeDraft(one, "drafted-2", "ada"), true);
    assert.equal(await store.removeDraft(one, "drafted-2", "ada"), false);
    // A draft kept in a change that fails is not kept.
    await assert.rejects(store.atomically(async (inside) => {
      await inside.removeDraft(one, "drafted", "grace");
      throw new Error("the copy failed");
    }), /the copy failed/);
    assert.ok(await store.draft(one, "drafted", "grace"));
    await store.remove(one, ["drafted", "drafted-2"]);
    assert.equal(await store.draft(one, "drafted", "ada"), undefined);
    assert.equal(await store.draft(one, "drafted", "grace"), undefined);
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
    const definition = await store.labelDefinition(one, "lbl-1");
    assert.ok(definition);
    const restricted = { ...definition, rules: { noDownload: true, noExternalSharing: true }, version: 3 };
    assert.equal(await store.updateLabelDefinition(one, restricted, 2), true);
    assert.deepEqual(await store.fileLabelRules(one, ["labeled-1", "labeled-1"]), [
      { fileId: "labeled-1", name: restricted.name, rules: restricted.rules },
    ]);
    assert.deepEqual(await store.fileLabelRules(one, ["missing"]), []);
    assert.deepEqual(await store.fileLabelRules(one), await store.fileLabelRules(one, ["labeled-1"]));
    assert.deepEqual(await store.fileLabelRules(one, []), []);
    assert.deepEqual(await store.fileLabelRules(two, ["labeled-1"]), []);
    assert.equal(await store.updateLabelDefinition(one, { ...restricted, state: "archived", version: 4 }, 3), true);
    assert.deepEqual(await store.fileLabelRules(one, ["labeled-1"]), []);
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
      contentHash: "h1", size: 42, createdBy: "grace", createdAt: 100, note: "initial",
    });
    await store.putFileVersion(one, {
      id: "ver-2", fileId: "ap-file-1", versionNumber: 2, contentRevision: 200,
      contentHash: "h2", size: 84, createdBy: "ada", createdAt: 200,
    });
    assert.equal((await store.latestFileVersion(one, "ap-file-1"))?.versionNumber, 2);
    assert.deepEqual([...await store.latestFileEditors(one, ["ap-file-1", "ap-file-2", "ap-file-1"])], [["ap-file-1", "ada"]]);
    assert.deepEqual([...await store.latestFileEditors(one, [])], []);
    assert.deepEqual([...await store.latestFileEditors(one, ["ap-file-2"])], []);
    assert.deepEqual([...await store.latestFileEditors(two, ["ap-file-1"])], []);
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
