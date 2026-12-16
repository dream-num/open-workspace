import assert from "node:assert/strict";
import { test } from "node:test";
import { createZipArchive } from "@open-workspace/server-core/data-export";
import { readArchive } from "./archive.ts";

test("archive excerpts leave room for other files and never recurse, execute or decode binary members", async () => {
  const nested = createZipArchive([{ path: "private.txt", data: Buffer.from("nested secret") }]);
  const bytes = createZipArchive([
    { path: "long.md", data: Buffer.from("a".repeat(24_000)) },
    { path: "nested.zip", data: nested },
    { path: "notes.txt", data: Buffer.from([0xff, 0x00, 0x41]) },
    { path: "folder/prices.csv", data: Buffer.from("price,1024") },
    { path: "__MACOSX/temp.txt", data: Buffer.from("junk") },
  ]);
  const result = await readArchive(bytes, undefined);
  assert.equal(result.total, 4);
  assert.equal(result.truncated, true);
  assert.ok(JSON.stringify(result).length < 16_000);
  assert.equal(result.entries[1].text, undefined);
  assert.equal(result.entries[2].text, undefined);
  assert.equal(result.entries[3].text, "price,1024");
  const single = await readArchive(bytes, undefined, "long.md");
  assert.ok(single.entries[0].text!.length > result.entries[0].text!.length);
  await assert.rejects(readArchive(bytes, undefined, "absent"));
  await assert.rejects(readArchive(bytes, undefined, "../notes.txt"));
});

test("the archive reader refuses corrupt, encrypted and oversized expansions before returning any content", async () => {
  const archive = createZipArchive([{ path: "a.txt", data: Buffer.from("a") }]);
  const corrupted = Buffer.from(archive);
  corrupted[35] ^= 1;
  await assert.rejects(readArchive(corrupted, undefined));
  const encrypted = Buffer.from(archive);
  const central = encrypted.indexOf(Buffer.from("504b0102", "hex"));
  encrypted[central + 8] |= 1;
  await assert.rejects(readArchive(encrypted, undefined));
  const bomb = createZipArchive([{ path: "repeat.txt", data: Buffer.alloc(1024 * 1024, 65) }]);
  await assert.rejects(readArchive(bomb, undefined), /compression ratio/);
});
