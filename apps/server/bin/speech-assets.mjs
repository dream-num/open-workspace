import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const models = {
  "tiny.en": "2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd",
  tiny: "c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1",
  base: "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de",
};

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
  const entries = await readdir(assets);
  const variant = Object.keys(models).find(name => entries.includes("sherpa-onnx-whisper-" + name + ".tar.bz2"));
  if (!variant) throw new Error("The speech assets directory needs a supported Whisper model archive.");
  const model = "sherpa-onnx-whisper-" + variant;
  await check(model + ".tar.bz2", "sha256", "hex", models[variant]);
  const directory = join(stage, "model");
  await mkdir(directory, { mode: 0o700 });
  await execute("tar", ["-xjf", archive, "-C", directory, "--strip-components", "1",
    ...["-encoder.int8.onnx", "-decoder.int8.onnx", "-tokens.txt"].map(suffix => model + "/" + variant + suffix)]);
  const segmentation = "sherpa-onnx-pyannote-segmentation-3-0";
  const segmentArchive = segmentation + ".tar.bz2", embedding = "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx";
  if (entries.includes(segmentArchive) !== entries.includes(embedding)) throw new Error("Supply both optional speaker models to install diarization.");
  if (entries.includes(embedding)) {
    await check(segmentArchive, "sha256", "hex", "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488");
    await execute("tar", ["-xjf", archive, "-C", directory, "--strip-components", "1", segmentation + "/model.onnx", segmentation + "/LICENSE"]);
    await rename(join(directory, "model.onnx"), join(directory, "speaker-segmentation.onnx"));
    await rename(join(directory, "LICENSE"), join(directory, "speaker-segmentation-LICENSE"));
    await check(embedding, "sha256", "hex", "f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498");
    await copyFile(archive, join(directory, "speaker-embedding.onnx"));
  }
  await rm(archive);
  const files = [];
  for (const dir of ["node_modules", "model"]) {
    const entries = await readdir(join(stage, dir), { recursive: true, withFileTypes: true });
    for (const entry of entries) if (entry.isFile()) files.push(relative(stage, join(entry.parentPath, entry.name)));
  }
  return files;
}
