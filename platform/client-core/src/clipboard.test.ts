import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { installClipboard, workspaceClipboard } from "./clipboard.ts";

afterEach(() => installClipboard(undefined));

test("where nothing can be copied the answer is no, never an error", async () => {
  assert.deepEqual(workspaceClipboard().capabilities(), { image: false, file: false });
  assert.equal(await workspaceClipboard().copyImage(new Blob(["x"], { type: "image/png" })), false);
  assert.equal(await workspaceClipboard().copyFile(new Blob(["x"]), Promise.resolve("https://w.example/#/file/1")), false);
});

test("a shell whose clipboard takes files is used in place of the browser's", async () => {
  const copied: unknown[] = [];
  installClipboard({
    capabilities: () => ({ image: true, file: true }),
    copyImage: async (png) => { copied.push(await png); return true; },
    copyFile: async (file) => { copied.push(file); return true; },
  });
  const file = new Blob(["video"]);
  assert.equal(workspaceClipboard().capabilities().file, true);
  assert.equal(await workspaceClipboard().copyFile(file, "https://w.example/#/file/1"), true);
  assert.deepEqual(copied, [file]);
});
