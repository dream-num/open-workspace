import assert from "node:assert/strict";
import { test } from "node:test";
import { embedPngAiMetadata, inspectCoreAiProvenance, makePngChunk } from "@open-workspace/core/ai-disclosure";
import { originKept } from "./provenance.ts";

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), makePngChunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])), makePngChunk("IEND", new Uint8Array())]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0xff, 0xd9]);

test("what a picture says of a model's part in it is said by what is drawn from it, as a PNG and as a JPEG", () => {
  const source = embedPngAiMetadata(png, { modelUse: "media.edit", generatedAt: "2026-12-11T08:00:00.000Z", contentKind: "media" });
  for (const [made, type] of [[png, "image/png"], [jpeg, "image/jpeg"]] as const) {
    const said = inspectCoreAiProvenance(originKept(source, made, type), type);
    assert.deepEqual([said.containsAiGenerated, said.modelUse, said.generatedAt], [true, "media.edit", "2026-12-11T08:00:00.000Z"], type);
    assert.equal(originKept(png, made, type), made, "a picture that says nothing adds nothing");
  }
});
