import assert from "node:assert/strict";
import { test } from "node:test";
import type { SitesRepository, StoredBinding, StoredHome, StoredProject, StoredProposal, StoredRelease, StoredSubmission, StoredVersion } from "./repository.ts";

/* What every store of the sites module does, run against each (memory here, both databases in platform/database). */

const ada = { id: "ada", name: "Ada" };
const project = (id: string, change: Partial<StoredProject> = {}): StoredProject => ({
  workspace: "default", id, version: 0, address: null, editorsPublish: false, release: null,
  createdAt: 100, createdBy: ada, updatedAt: 100, updatedBy: ada, ...change,
});
const version = (site: string, number: number, change: Partial<StoredVersion> = {}): StoredVersion => ({
  workspace: "default", site, version: number, files: [{ path: "index.html", size: 5, type: "text/html; charset=utf-8", hash: "h1" }],
  settings: { theme: null, navigation: [], logo: null }, createdAt: 100 + number, createdBy: ada, via: null, ...change,
});
const release = (site: string, number: number, change: Partial<StoredRelease> = {}): StoredRelease => ({
  workspace: "default", id: `${site}-r${number}`, site, number, version: number, publishedAt: 200 + number, publishedBy: ada, via: null, restoredFrom: null, ...change,
});
const proposal = (site: string, id: string, change: Partial<StoredProposal> = {}): StoredProposal => ({
  workspace: "default", id, site, kind: "navigation", content: { items: [{ label: "Home", target: { page: "index.html" } }] }, note: null,
  proposedBy: ada, via: "Claude", state: "open", createdAt: 300, decidedAt: null, decidedBy: null, ...change,
});

export function sitesRepositoryContract(name: string, make: () => SitesRepository | Promise<SitesRepository>) {
  test(`${name}: a Site is added once, changes only from the version it was read at, and its address is its own`, async () => {
    const store = await make();
    assert.equal(await store.addProject(project("s1")), true);
    assert.equal(await store.addProject(project("s1", { version: 9 })), false, "a second add keeps the first");
    assert.deepEqual(await store.project("default", "s1"), project("s1"));
    assert.equal(await store.project("other", "s1"), undefined, "another organization has no such Site");
    const themed = project("s1", { version: 1, address: "equipment", editorsPublish: true, release: "s1-r1", updatedAt: 150, updatedBy: { id: "grace", name: "Grace" } });
    assert.equal(await store.putProject(themed, 3), false, "a stale version changes nothing");
    assert.equal(await store.putProject(themed, 0), true);
    assert.deepEqual(await store.project("default", "s1"), themed);
    assert.deepEqual(await store.projectAt("default", "equipment"), themed);
    assert.equal(await store.projectAt("other", "equipment"), undefined);
    await store.addProject(project("s2", { createdAt: 200 }));
    await assert.rejects(store.putProject(project("s2", { address: "equipment", createdAt: 200 }), 0), "two Sites never share an address");
    assert.deepEqual((await store.projects("default")).map((entry) => entry.id), ["s1", "s2"]);
    assert.deepEqual((await store.projects("default", ["s2"])).map((entry) => entry.id), ["s2"]);
  });

  test(`${name}: versions, bytes, releases and proposals are kept per Site and go with it`, async () => {
    const store = await make();
    await store.addProject(project("s1"));
    await store.addVersion(version("s1", 1));
    const settings = {
      theme: { name: "Level", primary: "#e37400", surface: "#fff", text: "#000", font: "serif" },
      navigation: [{ label: "Catalog", target: { page: "catalog.html" } }, { label: "Help", target: { url: "https://example.com" } }], logo: "logo.png",
    };
    await store.addVersion(version("s1", 2, { via: "Open Workspace CLI", files: [], settings }));
    await assert.rejects(store.addVersion(version("s1", 2)), "a version is made once");
    assert.deepEqual(await store.version("default", "s1", 2), version("s1", 2, { via: "Open Workspace CLI", files: [], settings }));
    assert.deepEqual((await store.versions("default", "s1", 10)).map((entry) => entry.version), [2, 1]);
    assert.deepEqual((await store.versions("default", "s1", 1)).map((entry) => entry.version), [2]);

    await store.putBlob("default", "h1", "PGgxPg==", 5);
    await store.putBlob("default", "h1", "changed", 7);
    assert.deepEqual(await store.blobs("default", ["h1", "h2"]), new Map([["h1", "PGgxPg=="]]));
    assert.deepEqual(await store.blobs("other", ["h1"]), new Map());

    await store.addRelease(release("s1", 1));
    await store.addRelease(release("s1", 2, { restoredFrom: "s1-r1", version: 1, via: "Claude" }));
    await assert.rejects(store.addRelease(release("s1", 2, { id: "again" })), "a release number is given once");
    assert.deepEqual(await store.release("default", "s1-r2"), release("s1", 2, { restoredFrom: "s1-r1", version: 1, via: "Claude" }));
    assert.deepEqual((await store.releases("default", "s1")).map((entry) => entry.number), [2, 1]);

    await store.putProposal(proposal("s1", "p1"));
    await store.putProposal(proposal("s1", "p2", { kind: "binding", createdAt: 400, content: { source: "book" } }));
    const decided = proposal("s1", "p1", { state: "accepted", decidedAt: 500, decidedBy: { id: "grace", name: "Grace" }, note: "Shorter" });
    await store.putProposal(decided);
    assert.deepEqual(await store.proposal("default", "p1"), decided);
    assert.deepEqual((await store.proposals("default", "s1")).map((entry) => entry.id), ["p2", "p1"]);

    await store.removeProject("default", "s1");
    assert.equal(await store.project("default", "s1"), undefined);
    assert.deepEqual(await store.versions("default", "s1", 10), []);
    assert.deepEqual(await store.releases("default", "s1"), []);
    assert.deepEqual(await store.proposals("default", "s1"), []);
  });

  test(`${name}: a Site's bindings keep their fields, their names are their own, and a submission is claimed once`, async () => {
    const store = await make();
    await store.addProject(project("s1"));
    const binding: StoredBinding = {
      workspace: "default", id: "b1", site: "s1", name: "Equipment", source: "book", sheet: "sheet-1", target: { name: { id: "n1" } },
      direction: "read", operations: ["list"], allowDownload: false,
      fields: [{ header: "Device Name", type: "text", visible: true, writable: false, required: false }, { header: "Borrower", type: "text", visible: false, writable: false, required: false, filledBy: "submitter" }],
      createdAt: 100, createdBy: ada, updatedAt: 100,
    };
    await store.putBinding(binding);
    await store.putBinding({ ...binding, id: "b2", name: "Requests", target: { table: { id: "t1" } }, direction: "readwrite", operations: ["append"], allowDownload: true, createdAt: 200 });
    assert.deepEqual(await store.binding("default", "b1"), binding);
    assert.equal(await store.binding("other", "b1"), undefined);
    assert.deepEqual((await store.bindings("default", "s1")).map((entry) => entry.name), ["Equipment", "Requests"]);
    await assert.rejects(store.putBinding({ ...binding, id: "b3" }), "two bindings of a Site never share a name");
    await store.putBinding({ ...binding, fields: [], updatedAt: 300 });
    assert.deepEqual((await store.binding("default", "b1"))?.fields, []);

    const claim: StoredSubmission = { workspace: "default", binding: "b2", id: "sub-1", result: null, submittedBy: "ada", submittedAt: 400 };
    assert.equal(await store.claimSubmission(claim), true);
    assert.equal(await store.claimSubmission(claim), false);
    await store.completeSubmission("default", "b2", "sub-1", { row: 7 });
    assert.deepEqual(await store.submission("default", "b2", "sub-1"), { ...claim, result: { row: 7 } });
    await store.claimSubmission({ ...claim, id: "sub-2" });
    await store.releaseSubmission("default", "b2", "sub-2");
    assert.equal(await store.submission("default", "b2", "sub-2"), undefined);
    await store.removeBinding("default", "b2");
    assert.equal(await store.submission("default", "b2", "sub-1"), undefined);
    await store.removeProject("default", "s1");
    assert.deepEqual(await store.bindings("default", "s1"), []);
  });

  test(`${name}: an organization has at most one company home, changed from the version it was read at`, async () => {
    const store = await make();
    const home: StoredHome = {
      workspace: "default", site: "s1", drive: "d1", name: "Company Home", logo: { type: "image/png", data: "iVBORw0KGgo=" }, theme: { primary: "#0b8043" },
      navigation: [{ label: "Handbook", target: { resource: { workspace: "default", type: "drive.file", id: "doc-1" } } }], version: 1, changedAt: 100, changedBy: ada,
    };
    assert.equal(await store.home("default"), undefined);
    assert.equal(await store.putHome(home, 1), false, "there is none to change yet");
    assert.equal(await store.putHome(home, 0), true);
    assert.deepEqual(await store.home("default"), home);
    assert.equal(await store.home("other"), undefined);
    const renamed = { ...home, name: "Intranet", logo: null, theme: null, navigation: [], drive: null, version: 2 };
    assert.equal(await store.putHome(renamed, 0), false, "a stale change changes nothing");
    assert.equal(await store.putHome(renamed, 1), true);
    assert.deepEqual(await store.home("default"), renamed);
    await store.removeHome("default");
    assert.equal(await store.home("default"), undefined);
  });

  test(`${name}: what is stored together stays together or not at all`, async () => {
    const store = await make();
    await store.addProject(project("s1"));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.addVersion(version("s1", 1));
      await inside.putProject(project("s1", { version: 1 }), 0);
      throw new Error("stopped");
    }));
    assert.equal((await store.project("default", "s1"))?.version, 0);
    assert.equal(await store.version("default", "s1", 1), undefined);
  });
}
