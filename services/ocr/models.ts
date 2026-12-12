import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Official PP-OCRv6 ONNX exports and the matching character tables. Never fetch from the recognition path.
const weights = {
  tiny: ["193bab7a04fca699a6c82e6abb5b81bdb28177f0abd4062552b04908dafb19f8", "9ef676d6ed3c88256a2d92c640c44f25b0c40947e111b14b8be8f594091563e6"],
  small: ["d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e", "5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634"],
  medium: ["eb13b44b25bb36f89528b68720af8a61d9cf381176107f465db1757b65d086e1", "9c09abf0957f7968c7586464b7397b84ad2387a0497a351af40e9acc71b673ba"],
};
export type Tier = keyof typeof weights;
export const tiers = Object.keys(weights) as Tier[];

export async function verifyModels(root: string, tier: Tier, download = false) {
  const directory = join(root, tier);
  if (download) await mkdir(directory, { recursive: true });
  async function file(name: string, digest: string, url: string) {
    const path = join(directory, name);
    let bytes: Uint8Array;
    if (download) {
      const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
      if (!response.ok) throw new Error(`Could not download ${tier}/${name} (${response.status}).`);
      bytes = new Uint8Array(await response.arrayBuffer());
    } else bytes = await readFile(path);
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`Unexpected digest for ${tier}/${name}.`);
    if (download) await writeFile(path, bytes);
  }
  for (const [index, part] of ["det", "rec"].entries()) {
    await file(part + ".onnx", weights[tier][index],
      `https://huggingface.co/PaddlePaddle/PP-OCRv6_${tier}_${part}_onnx/resolve/main/inference.onnx`);
  }
  await file("dict.txt", tier === "tiny" ? "c5cbe34ef40c29c4df07ed012bf96569cb69a2d2a01a07027e9f13cb832bd9cd"
    : "b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d",
    "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/5cf92330404ea5860077b488557bdce2268e980e/ppocr/utils/dict/" +
    (tier === "tiny" ? "ppocrv6_tiny_dict.txt" : "ppocrv6_dict.txt"));
}
