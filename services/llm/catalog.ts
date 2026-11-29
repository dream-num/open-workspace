import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

export const catalog = [
  { id: "qwen2.5-0.5b-instruct", kind: "chat", file: "qwen2.5-0.5b-instruct-q4_k_m.gguf", bytes: 491400032,
    sha256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db", license: "Apache-2.0",
    source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf" },
  { id: "nomic-embed-text-v1.5", kind: "embedding", file: "nomic-embed-text-v1.5.Q4_K_M.gguf", bytes: 84106624,
    sha256: "d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac", license: "Apache-2.0",
    source: "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/0188c9bf409793f810680a5a431e7b899c46104c/nomic-embed-text-v1.5.Q4_K_M.gguf" },
] as const;

export async function installedModels(directory: string) {
  const installed = [];
  for (const entry of catalog) {
    const path = join(directory, entry.file);
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!info) continue;
    if (!info.isFile() || info.size !== entry.bytes) throw new Error("Incorrect model file size for " + entry.id);
    const hash = createHash("sha256");
    for await (const part of createReadStream(path)) hash.update(part);
    if (hash.digest("hex") !== entry.sha256) throw new Error("Incorrect model checksum for " + entry.id);
    installed.push({ ...entry, path });
  }
  if (!installed.length) throw new Error("Place a supported GGUF model from the catalog in the models directory.");
  return installed;
}
