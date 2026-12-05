import assert from "node:assert/strict";
import { test } from "node:test";
import type { SitesRepository, StoredHome, StoredProject, StoredProposal, StoredRelease, StoredVersion } from "./repository.ts";

/* What every store of the sites module does, run against each (memory here, both databases in platform/database). */

const ada = { id: "ada", name: "Ada" };
const project = (id: string, change: Partial<StoredProject> = {}): StoredProject => ({
  workspace: "default", id, version: 0, address: null, editorsPublish: false, release: null,
  publicAccess: false, customDomain: null, searchIndexing: true, announcementBanner: null, analyticsId: null, unpublishedAt: null,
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
const home = (site: string, change: Partial<StoredHome> = {}): StoredHome => ({
  workspace: "default", site, drive: null, name: "Company Home", logo: null, theme: { primary: "#1a73e8" }, navigation: [], version: 1,
  designatedAt: 400, designatedBy: ada, updatedAt: 400, updatedBy: ada, ...change,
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

  test(`${name}: an organization has one company home, changed only from the version it was read at`, async () => {
    const store = await make();
    assert.equal(await store.home("default"), undefined);
    assert.equal(await store.putHome(home("s1"), 1), false, "nothing is there to change yet");
    assert.equal(await store.putHome(home("s1"), 0), true);
    assert.equal(await store.putHome(home("s2"), 0), false, "a second one is not added beside the first");
    assert.deepEqual(await store.home("default"), home("s1"));
    assert.equal(await store.home("other"), undefined, "another organization has its own");
    const changed = home("s2", {
      drive: "d1", name: "Intranet", logo: { hash: "h9", type: "image/png", size: 12 }, theme: { primary: "#0b8043", surface: "#f8f9fa" }, version: 2,
      navigation: [{ label: "Handbook", target: { resource: { workspace: "default", type: "drive.file", id: "f1" } } }, { label: "News", target: { page: "news.html" } }],
      updatedAt: 500, updatedBy: { id: "hedy", name: "Hedy" },
    });
    assert.equal(await store.putHome(changed, 3), false, "a stale version changes nothing");
    assert.equal(await store.putHome(changed, 1), true);
    assert.deepEqual(await store.home("default"), changed);
    assert.equal(await store.putHome(home("s9", { workspace: "other" }), 0), true);
    assert.equal((await store.home("other"))?.site, "s9");
    assert.equal((await store.home("default"))?.site, "s2");
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putHome(home("s3", { version: 3 }), 2);
      throw new Error("stopped");
    }));
    assert.equal((await store.home("default"))?.site, "s2");
  });
}
