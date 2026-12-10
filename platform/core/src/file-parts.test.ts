import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Ajv } from "ajv";
import { routes } from "./api.ts";
import {
  FILE_PART_FILE_NAME_LENGTH, FILE_PART_NAME, FILE_PART_SHA256, FILE_PARTS_USED_FIELD, filePartAddedEvent, filePartFileName, filePartMediaType, filePartNames,
  filePartOperations, filePartSchema, filePartsRemovedEvent, UNKNOWN_PART_TYPE, type FilePart,
} from "./file-parts.ts";

const sha256 = createHash("sha256").update("a part").digest("hex");

test("a part's name is one path segment: its hash, or an id a server module gave", () => {
  assert.ok(FILE_PART_SHA256.test(sha256));
  for (const name of [sha256, "4f0d9d0c-6d6b-4c53-9a0e-3d2f6f0a8a11", "source", "a.b_c-1", "A".repeat(128)]) assert.ok(FILE_PART_NAME.test(name), name);
  for (const name of ["", ".", "..", ".hidden", "a/b", "a\\b", "a b", "a?b", "a%2Fb", "A".repeat(129), "\u00e9"]) assert.ok(!FILE_PART_NAME.test(name), name);
  assert.ok(!FILE_PART_SHA256.test(sha256.toUpperCase()));
  assert.equal(routes.fileParts("f1"), "/workspace-api/files/f1/parts");
  assert.equal(routes.filePart("f1", sha256), `/workspace-api/files/f1/parts/${sha256}`);
});

test("a part's schema takes a part and refuses what is not one", () => {
  const valid = new Ajv({ strict: false }).compile(filePartSchema);
  const part: FilePart = { name: sha256, sha256, size: 6, mediaType: "image/png", fileName: "logo.png", createdAt: 1767225600000 };
  assert.ok(valid(part), JSON.stringify(valid.errors));
  const { fileName: _fileName, ...bare } = part;
  assert.ok(valid(bare));
  assert.ok(!valid({ ...part, name: "a/b" }));
  assert.ok(!valid({ ...part, sha256: "abc" }));
  assert.ok(!valid({ ...part, size: -1 }));
  assert.ok(!valid({ ...part, key: "blob-key" }), "where the bytes are kept is never part of a part");
  const { mediaType: _mediaType, ...untyped } = part;
  assert.ok(!valid(untyped));
});

test("the capabilities and the events of parts are Drive's, and one capability removes the parts nothing uses", () => {
  assert.deepEqual(filePartOperations, { list: "drive.file.part.list", get: "drive.file.part.get", put: "drive.file.part.put", clean: "drive.file.part.clean" });
  assert.equal(filePartAddedEvent.type, "files.file.part.added");
  assert.equal(filePartAddedEvent.resource, "drive.file");
  assert.deepEqual(filePartAddedEvent.data.required, ["id", "kind", "name", "sha256", "size", "mediaType"]);
  assert.equal(filePartsRemovedEvent.type, "files.file.part.removed");
  assert.equal(filePartsRemovedEvent.resource, "drive.file");
  assert.deepEqual(filePartsRemovedEvent.data.required, ["id", "kind", "reason", "names", "bytes"]);
  assert.deepEqual(filePartsRemovedEvent.data.properties.reason.enum, ["expired", "cleaned"]);
});

test("a part that is unused says since when, and a part in use does not", () => {
  const valid = new Ajv({ strict: false }).compile(filePartSchema);
  const part: FilePart = { name: sha256, sha256, size: 6, mediaType: "image/png", createdAt: 1767225600000 };
  assert.ok(valid(part));
  assert.ok(valid({ ...part, unusedSince: 1767225600001 }));
  assert.ok(!valid({ ...part, unusedSince: "yesterday" }));
});

test("the names a save declares are kept once each, and a list with a name no part could have is no list", () => {
  assert.equal(FILE_PARTS_USED_FIELD, "parts");
  assert.deepEqual(filePartNames([]), []);
  assert.deepEqual(filePartNames([sha256, "source", sha256]), [sha256, "source"]);
  for (const given of [undefined, null, "source", { 0: "source" }, [sha256, "a/b"], [".."], [1], [sha256, null]]) assert.equal(filePartNames(given), undefined, JSON.stringify(given));
});

test("a part keeps a plain media type and a bare file name", () => {
  assert.equal(filePartMediaType("image/png"), "image/png");
  assert.equal(filePartMediaType(" Image/PNG; charset=binary "), "image/png");
  assert.equal(filePartMediaType("image/svg+xml"), "image/svg+xml");
  for (const given of [undefined, null, "", "png", "image/", "text/html\r\nX-Injected: 1", "a b/c"]) assert.equal(filePartMediaType(given), UNKNOWN_PART_TYPE, String(given));
  assert.equal(filePartFileName("logo.png"), "logo.png");
  assert.equal(filePartFileName("C:\\Users\\ada\\Pictures\\logo.png"), "logo.png");
  assert.equal(filePartFileName("/home/ada/logo.png"), "logo.png");
  assert.equal(filePartFileName("lo\r\ngo.png"), "logo.png");
  assert.equal(filePartFileName("  "), undefined);
  assert.equal(filePartFileName(undefined), undefined);
  assert.equal(filePartFileName("x".repeat(400))?.length, FILE_PART_FILE_NAME_LENGTH);
});
