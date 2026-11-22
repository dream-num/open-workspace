import assert from "node:assert/strict";
import { test } from "node:test";
import { actionsOf } from "./permissions.ts";

/* NC-04: Nextcloud's bits keep their meaning, read is not download, share is not managing access, unknown is not granted. */

const allowDownload = JSON.stringify([{ scope: "permissions", key: "download", value: true }]);
const denyDownload = JSON.stringify([{ scope: "permissions", key: "download", value: false }]);

test("a person's own file may be read, downloaded, written, renamed and deleted, never its access managed", () => {
  assert.deepEqual(actionsOf("RGDNVW", undefined, false),
    { read: true, download: true, edit: true, share: true, manageAccess: false, delete: true, rename: true, createChild: false });
});

test("a read-only share is read, and downloaded only when the share says so", () => {
  assert.deepEqual(actionsOf("SG", allowDownload, false),
    { read: true, download: true, edit: false, share: false, manageAccess: false, delete: false, rename: false, createChild: false });
  assert.equal(actionsOf("SG", denyDownload, false).download, false, "hidden download");
  assert.equal(actionsOf("SG", undefined, false).download, false, "a share that says nothing of downloading");
  assert.equal(actionsOf("S", allowDownload, false).download, false, "without G the bytes are not read out");
  assert.equal(actionsOf("SG", "not json", false).download, false);
});

test("sharing further is not managing access, and letters that are not known grant nothing", () => {
  const shared = actionsOf("SRGNW", allowDownload, false);
  assert.deepEqual([shared.share, shared.manageAccess, shared.rename, shared.edit], [true, false, false, true]);
  assert.deepEqual(actionsOf("XYZ", undefined, false), { read: true, download: false, edit: false, share: false, manageAccess: false, delete: false, rename: false, createChild: false });
  assert.equal(actionsOf(undefined, undefined, false).download, false);
});

test("a folder takes new items with C or K and is never downloaded as a file", () => {
  assert.deepEqual([actionsOf("RGDNVCK", undefined, true).createChild, actionsOf("RGDNVCK", undefined, true).download], [true, false]);
  assert.equal(actionsOf("RGDNV", undefined, true).createChild, false);
});
