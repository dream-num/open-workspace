import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { parseLicenseUpload } from "./license-file.ts";

/** Builds a minimal valid ZIP archive with stored (0) or deflated (8) entries. */
function makeZip(entries: Array<{ name: string; content: string; method?: 0 | 8; flags?: number }>): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.content, "utf8");
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.byteLength + nameBytes.byteLength + body.byteLength;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, centralBuf, eocd]));
}

test("parseLicenseUpload accepts JSON and Univer ZIP archives (stored and deflated)", async () => {
  const jsonBytes = new TextEncoder().encode(JSON.stringify({ license: " fixture-lic ", licenseKey: " fixture-key " }));
  assert.deepEqual(await parseLicenseUpload(jsonBytes), { license: "fixture-lic", licenseKey: "fixture-key" });

  const deflated = makeZip([
    { name: "license.txt", content: "fixture-deflated-license\n", method: 8 },
    { name: "licenseKey.txt", content: "fixture-deflated-key\n", method: 8 },
  ]);
  assert.deepEqual(await parseLicenseUpload(deflated), { license: "fixture-deflated-license", licenseKey: "fixture-deflated-key" });

  const nestedWithJunk = makeZip([
    { name: "__MACOSX/._license.txt", content: "junk", method: 0 },
    { name: "license-univer/license.txt", content: "fixture-stored-license", method: 0 },
    { name: "license-univer/licenseKey.txt", content: "fixture-stored-key", method: 0 },
  ]);
  assert.deepEqual(await parseLicenseUpload(nestedWithJunk), { license: "fixture-stored-license", licenseKey: "fixture-stored-key" });
});

test("parseLicenseUpload rejects incomplete, encrypted, traversal and duplicate license archives", async () => {
  await assert.rejects(() => parseLicenseUpload(new TextEncoder().encode('{"license":"only"}')));
  await assert.rejects(() => parseLicenseUpload(makeZip([{ name: "license.txt", content: "only" }])));
  await assert.rejects(() => parseLicenseUpload(makeZip([
    { name: "license.txt", content: "a", flags: 0x1 },
    { name: "licenseKey.txt", content: "b", flags: 0x1 },
  ])));
  await assert.rejects(() => parseLicenseUpload(makeZip([
    { name: "../license.txt", content: "a" },
    { name: "licenseKey.txt", content: "b" },
  ])));
  await assert.rejects(() => parseLicenseUpload(makeZip([
    { name: "a/license.txt", content: "first" },
    { name: "b/license.txt", content: "second" },
    { name: "licenseKey.txt", content: "key" },
  ])));
});
