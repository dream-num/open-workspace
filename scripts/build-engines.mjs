import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { asset, engineFilename, engines, hostPlatform, root } from "./engines.mjs";
import { workspaceCrates } from "./engine-licenses.mjs";
import { notices } from "./licenses.mjs";

const release = process.argv.includes("--package");
const platform = hostPlatform();
const [os, cpu, abi] = platform.split("-");

const byWorkspace = new Map();
for (const engine of engines()) {
  const workspace = engine.workspace ?? "engines";
  byWorkspace.set(workspace, [...(byWorkspace.get(workspace) ?? []), engine]);
}

for (const [workspace, list] of byWorkspace) {
  const target = process.env.CARGO_TARGET_DIR
    ? resolve(process.env.CARGO_TARGET_DIR)
    : resolve(root, workspace, "target");
  const cargo = ["build", "--manifest-path", join(workspace, "Cargo.toml"), "--workspace", "--locked", "--release"];
  execFileSync("cargo", cargo, { cwd: root, stdio: "inherit" });

  for (const engine of list) {
    const filename = engineFilename(engine, platform);
    const builtPath = engine.kind === "binary"
      ? join(target, "release", filename)
      : join(target, "release", os === "win32"
        ? engine.crate.replaceAll("-", "_") + ".dll"
        : "lib" + engine.crate.replaceAll("-", "_") + (os === "darwin" ? ".dylib" : ".so"));
    const path = join(root, engine.dir, filename);
    copyFileSync(builtPath, path);
    if (engine.kind === "binary" && os !== "win32") chmodSync(path, 0o755);
    if (!release) continue;

    const folder = join(root, "engines/dist", engine.name + "-" + platform);
    mkdirSync(folder, { recursive: true });
    const stagedPath = join(folder, filename);
    copyFileSync(path, stagedPath);
    const flatAsset = join(root, "engines/dist", asset(engine, platform));
    copyFileSync(path, flatAsset);
    if (engine.kind === "binary" && os !== "win32") {
      chmodSync(stagedPath, 0o755);
      chmodSync(flatAsset, 0o755);
    }
    copyFileSync(join(root, "LICENSE"), join(folder, "LICENSE"));
    writeFileSync(join(folder, "THIRD-PARTY-NOTICES.txt"), notices({}, workspaceCrates(root, workspace)));
    const manifest = engine.kind === "binary"
      ? {
          name: engine.npmPrefix + "-" + platform,
          version: engine.version,
          license: "Apache-2.0",
          bin: { [engine.binary]: filename },
          files: [filename, "LICENSE", "THIRD-PARTY-NOTICES.txt"],
          os: [os],
          cpu: [cpu],
          ...(os === "linux" ? { libc: [abi === "gnu" ? "glibc" : "musl"] } : {}),
        }
      : {
          name: engine.npmPrefix + "-" + platform,
          version: engine.version,
          license: "Apache-2.0",
          main: filename,
          os: [os],
          cpu: [cpu],
          ...(os === "linux" ? { libc: [abi === "gnu" ? "glibc" : "musl"] } : {}),
        };
    writeFileSync(join(folder, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
}
