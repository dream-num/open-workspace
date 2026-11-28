import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/** Install the application on the builder so a native system package starts without a registry or system Node. */
export async function stageRuntime(bundle, tarball, platform) {
  if (process.platform !== platform || !["arm64", "x64"].includes(process.arch) || process.versions.node.split(".")[0] !== "24") {
    throw new Error("Use the official Node 24 x64 or arm64 distribution on the target operating system and architecture.");
  }
  const windows = platform === "win32";
  const nodeRoot = windows ? dirname(process.execPath) : dirname(dirname(process.execPath));
  const executable = join(bundle, windows ? "bin/node.exe" : "bin/node");
  await mkdir(join(bundle, "bin"), { recursive: true });
  await copyFile(process.execPath, executable);
  if (!windows) await chmod(executable, 0o755);
  await copyFile(join(nodeRoot, "LICENSE"), join(bundle, "NODE-LICENSE"));
  execFileSync(process.execPath, [join(nodeRoot, windows ? "node_modules/npm/bin/npm-cli.js" : "lib/node_modules/npm/bin/npm-cli.js"), "install",
    "--prefix", bundle, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", "--", resolve(tarball)], { stdio: "inherit" });
  // npm's temporary root manifest records the builder's path to the tarball.
  await rm(join(bundle, "package.json"), { force: true });
  await rm(join(bundle, "node_modules/.package-lock.json"), { force: true });
  const manifest = JSON.parse(await readFile(join(bundle, "node_modules/@open-workspace/server/package.json"), "utf8"));
  if (manifest.name !== "@open-workspace/server" || !/^\d+\.\d+\.\d+$/u.test(manifest.version)) throw new Error("Expected a release of @open-workspace/server.");
  return manifest.version;
}
