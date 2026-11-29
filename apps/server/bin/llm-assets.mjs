import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** The operator selects local weights; the packaged service validates their pinned contents and native binding before enrollment. */
export async function installModelAssets(stage, archive, assets, runtime) {
  if (runtime?.platform !== process.platform || runtime.arch !== process.arch) throw new Error("Select the model package built for this host's operating system and architecture.");
  if (!Array.isArray(runtime.weights) || !runtime.weights.length || !runtime.weights.every(file => typeof file === "string" && /^[a-z0-9][a-z0-9._-]*\.gguf$/i.test(file))) {
    throw new Error("The model package does not declare its supported GGUF files.");
  }
  await execute("tar", ["-xzf", archive, "-C", stage, "--strip-components", "1", "package/node_modules"]);
  const model = join(stage, "model");
  await mkdir(model, { mode: 0o700 });
  const weights = [];
  for (const file of runtime.weights) {
    try { await copyFile(join(assets, file), join(model, file), constants.COPYFILE_FICLONE); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    weights.push("model/" + file);
  }
  if (!weights.length) throw new Error("Select at least one supported GGUF model in the assets directory.");
  await execute(process.execPath, [join(stage, "llm.mjs"), "--check-models"], { cwd: stage, timeout: 90_000,
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT, WORKSPACE_LLM_DIRECTORY: model } });
  return weights;
}
