import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const models = {
  "tiny.en": "2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd",
  tiny: "c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1",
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
  const directory = join(stage, "model");
  await mkdir(directory, { mode: 0o700 });
  if (entries.includes("sensevoice-small-int8.onnx")) {
    if (variant) throw new Error("Choose one speech model profile for this installation.");
    const files = [
      ["sensevoice-small-int8.onnx", "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"],
      ["sensevoice-tokens.txt", "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"],
      ["sensevoice-LICENSE", "7dba975a2069691db4992b0592d70828b330d2f8a30a71450f4e152a554e84f8"],
    ];
    for (const [name, digest] of files) {
      await check(name, "sha256", "hex", digest);
      await copyFile(archive, join(directory, name));
    }
    await writeFile(join(directory, "sensevoice-NOTICE"), [
      "SenseVoiceSmall by FunAudioLLM (Alibaba Group). FunASR Model Open Source License Agreement 1.1; see sensevoice-LICENSE.",
      "Original model: https://huggingface.co/FunAudioLLM/SenseVoiceSmall",
      "Sherpa-ONNX INT8 conversion: https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/2365baeacb507f821a0c8120fcee3d484dba7a07",
    ].join("\n") + "\n");
  } else {
    if (!variant) throw new Error("The speech assets directory needs a supported Whisper archive or SenseVoiceSmall INT8 assets.");
    const model = "sherpa-onnx-whisper-" + variant;
    await check(model + ".tar.bz2", "sha256", "hex", models[variant]);
    await execute("tar", ["-xjf", archive, "-C", directory, "--strip-components", "1",
      ...["-encoder.int8.onnx", "-decoder.int8.onnx", "-tokens.txt"].map(suffix => model + "/" + variant + suffix)]);
  }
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
