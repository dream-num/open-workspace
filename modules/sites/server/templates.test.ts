import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { drafts } from "./drafts.ts";
import { memorySites } from "./memory.ts";
import { starterPreview } from "./starter-preview.ts";
import { templateFiles, templateIds } from "./templates.ts";

const localized = new Set(["blank", "event", "club", "project", "team", "help-center"]);

test("every gallery starter has a self-contained example only while its files match the original", async () => {
  const store = drafts({ repository: memorySites() });
  const caller: ExecutionContext = {
    workspace: "workspace", actor: { id: "pat", name: "Pat", kind: "person" }, channel: "page", requestId: "site", scopes: ["read", "write"],
  };
  const name = "A & B </title><script>changed()</script>";
  for (const id of templateIds.filter(id => !localized.has(id) || id === "blank")) {
    const { files } = templateFiles(id, name, "zh-CN");
    const saved = await store.prepare(caller, { files });
    const version = saved.map(entry => entry.file);
    const example = starterPreview(id, name, version);
    assert.ok(example, id);
    assert.match(example, /default-src 'none'/);
    assert.doesNotMatch(example, /<script>changed\(\)|<script src=|href="style.css"|href="#|src="\w+\.webp"|url\(\w+\.webp\)|window\.workspace/);
    for (const file of version) {
      const changed = version.map(entry => entry === file ? { ...entry, hash: "changed" } : entry);
      assert.equal(starterPreview(id, name, changed), undefined, file.path);
    }
  }
});

test("the gallery collection uses one English edition across workspace languages", () => {
  const collection = templateIds.filter(id => !localized.has(id));
  assert.equal(collection.length, 20);
  for (const id of collection) {
    const english = templateFiles(id, "A & B", "en-US");
    assert.deepEqual(templateFiles(id, "A & B", "zh-CN"), english);
    assert.match(english.files[0].content!, /<html lang="en">/);
    assert.match(english.files[0].content!, /<title>A &amp; B<\/title>/);
  }
});

test("localized site starters keep page paths and translate navigation and page text", () => {
  for (const id of templateIds.filter(id => localized.has(id))) {
    const english = templateFiles(id, "A & B");
    const draft = templateFiles(id, "A & B", "zh-CN");
    assert.deepEqual(draft.files.map(file => file.path), english.files.map(file => file.path));
    assert.deepEqual(draft.navigation.map(item => item.target), english.navigation.map(item => item.target));
    for (const item of draft.navigation) assert.match(item.label, /\p{Script=Han}/u);
    for (const file of draft.files.filter(file => file.path.endsWith(".html"))) {
      assert.match(file.content!, /<html lang="zh-CN">/);
      assert.match(file.content!, /<title>.*A &amp; B<\/title>/);
      assert.match(file.content!, /<h1>\p{Script=Han}/u);
      assert.doesNotMatch(file.content!.split("<body>")[1], />[a-zA-Z]/);
    }
    assert.deepEqual(templateFiles(id, "A & B", "en-US"), english);
  }
});

test("only the server's original starter photos can enter a Site without a Drive reference", async () => {
  const store = drafts({ repository: memorySites() });
  const caller: ExecutionContext = {
    workspace: "workspace", actor: { id: "pat", name: "Pat", kind: "person" }, channel: "page", requestId: "site", scopes: ["read", "write"],
  };
  const { files } = templateFiles("hub", "Company");
  const photo = files.find(file => file.path === "studio.webp")!;
  await assert.rejects(store.prepare(caller, { files: [{ ...photo }] }), /Upload media to Drive/);
  const limits = { bytes: 1024 * 1024, files: 5 };
  const draft = await store.change(caller, "team", 0, { files }, limits);
  const original = await store.read(caller.workspace, draft.files, photo.path);
  assert.equal(original?.bytes.toString("base64"), photo.content);
  assert.equal(original?.file.type, "image/webp");
  await assert.rejects(store.change(caller, "team", 1, { put: [photo] }, { ...limits, bytes: 1 }), /larger|limit|bytes/i);
});
