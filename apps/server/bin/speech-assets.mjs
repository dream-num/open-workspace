import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const model = "sherpa-onnx-whisper-tiny.en";
const modelDigest = "2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd";

/** Copy and authenticate each upstream archive before extracting it, so the installation also works offline. */
export async function installSpeechAssets(stage, assets, manifest) {
  const { version, integrity } = manifest.openWorkspace.speech;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid recognition runtime version.");
  const native = "sherpa-onnx-" + (process.platform === "win32" ? "win" : process.platform) + "-" + process.arch;
  if (!integrity?.[native] || !integrity["sherpa-onnx-node"]) throw new Error("The speech package has no pinned recognition runtime for this host.");
  const archive = join(stage, ".asset");
  async function check(name, algorithm, encoding, expected) {
    await copyFile(join(assets, name), archive);
    const hash = createHash(algorithm);
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest(encoding) !== expected) throw new Error("The speech asset did not match the qualified release: " + name);
  }
  for (const name of ["sherpa-onnx-node", native]) {
    await check(name + "-" + version + ".tgz", "sha512", "base64", integrity[name]);
    const destination = join(stage, "node_modules", name);
    await mkdir(destination, { recursive: true, mode: 0o700 });
    await execute("tar", ["-xzf", archive, "-C", destination, "--strip-components", "1", "package"]);
  }
  await check(model + ".tar.bz2", "sha256", "hex", modelDigest);
  const directory = join(stage, "model");
  await mkdir(directory, { mode: 0o700 });
  await execute("tar", ["-xjf", archive, "-C", directory, "--strip-components", "1",
    ...["tiny.en-encoder.int8.onnx", "tiny.en-decoder.int8.onnx", "tiny.en-tokens.txt"].map(name => model + "/" + name)]);
  await rm(archive);
  const files = [];
  for (const dir of ["node_modules", "model"]) {
    const entries = await readdir(join(stage, dir), { recursive: true, withFileTypes: true });
    for (const entry of entries) if (entry.isFile()) files.push(relative(stage, join(entry.parentPath, entry.name)));
  }
  return files;
}
