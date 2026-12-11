import { embedJpegAiMetadata, embedPngAiMetadata, inspectCoreAiProvenance } from "@open-workspace/core/ai-disclosure";

/*
 * What an image file's picture says of a model's part in it goes on to what is made of it (BP65, P1.4). Drawing a
 * result makes new bytes, which say nothing, so whoever exports one, the page or the server, writes it into them again.
 * Pure, the same on both sides.
 */

/** `made`, a PNG or a JPEG drawn from `source`, with what `source` says of its origin. */
export function originKept(source: Uint8Array, made: Uint8Array, type: "image/png" | "image/jpeg"): Uint8Array {
  const said = inspectCoreAiProvenance(source);
  if (!said.containsAiGenerated) return made;
  return (type === "image/png" ? embedPngAiMetadata : embedJpegAiMetadata)(made, {
    modelUse: said.modelUse ?? "unknown", generatedAt: said.generatedAt ?? new Date().toISOString(), humanEdited: said.humanEdited,
    contentKind: said.contentKind ?? "media", mediaType: type, serviceProviderCode: said.serviceProviderCode, produceId: said.produceId,
  });
}
