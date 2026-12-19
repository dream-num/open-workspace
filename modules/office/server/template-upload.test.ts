import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { getPdfsEmptySnapshot } from "@univerjs-pro/pdfs";
import { portableSnapshot } from "@open-workspace/core/files";
import { inlineBytes, inlinePicturesToParts, partsToInline } from "./pictures.ts";
import { bindTemplateImages, templateUpload } from "./template-upload.ts";

test("a PDF template binds its decoded images to the copy without changing the original streams", async () => {
  const source = getPdfsEmptySnapshot("source", "Report");
  const red = Buffer.from("red-bytes");
  const stream = { storage: "inline-base64", mimeType: "image/png", value: red.toString("base64") };
  const assets = {
    ...source.document.assets,
    images: { photo: { id: "photo", decodedAssetId: "decoded" }, other: { id: "other", rawStreamAssetId: "original" } },
    streams: { decoded: stream, original: { storage: "native-ref" } },
  };
  const upload = () => templateUpload(portableSnapshot("pdf", "Report", {
    ...source, document: { ...source.document, assets },
  }), "Report");
  const { snapshot } = await upload();
  assets.streams.original.storage = "external-file";
  await assert.rejects(upload, /self-contained/);
  assert.equal(await inlineBytes(snapshot, async () => undefined), red.byteLength);
  const name = createHash("sha256").update(red).digest("hex");
  assert.equal(await inlinePicturesToParts(snapshot, async (bytes, type) => {
    assert.equal(type, "image/png");
    assert.deepEqual(Buffer.from(bytes), red);
    return name;
  }), 1);
  bindTemplateImages(snapshot);
  assert.deepEqual(snapshot.resourceBindings, {
    photo: { kind: "universer-resource", imageSourceType: "UUID", source: name, mimeType: "image/png", byteLength: red.byteLength },
  });
  assert.equal(await partsToInline(snapshot, async part => part === name ? { bytes: red, mediaType: "image/png" } : undefined), 1);
  assert.deepEqual((snapshot.document as typeof source.document).assets.streams.decoded, stream);
});
