import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { asset, engines, hostPlatform, root } from "./engines.mjs";
import { engineCrates } from "./engine-licenses.mjs";
import { notices } from "./licenses.mjs";

const release = process.argv.includes("--package");
const target = resolve(process.env.CARGO_TARGET_DIR || join(root, "engines/target"));
const platform = hostPlatform();
const [os, cpu, abi] = platform.split("-");
const cargo = ["build", "--manifest-path", "engines/Cargo.toml", "--workspace", "--locked", "--release"];
execFileSync("cargo", cargo, { cwd: root, stdio: "inherit" });
for (const engine of engines()) {
  const crate = engine.crate.replaceAll("-", "_");
  const library = os === "win32" ? crate + ".dll" : "lib" + crate + (os === "darwin" ? ".dylib" : ".so");
  const binary = engine.name + ".node";
  const path = join(root, engine.dir, binary);
  copyFileSync(join(target, "release", library), path);
  if (!release) continue;
  const folder = join(root, "engines/dist", engine.name + "-" + platform);
  mkdirSync(folder, { recursive: true });
  copyFileSync(path, join(folder, binary));
  copyFileSync(path, join(root, "engines/dist", asset(engine, platform)));
  copyFileSync(join(root, "LICENSE"), join(folder, "LICENSE"));
  writeFileSync(join(folder, "THIRD-PARTY-NOTICES.txt"), notices({}, engineCrates(root)));
  const manifest = { name: engine.npmPrefix + "-" + platform, version: engine.version, license: "Apache-2.0",
    main: binary, os: [os], cpu: [cpu], ...(os === "linux" ? { libc: [abi === "gnu" ? "glibc" : "musl"] } : {}) };
  writeFileSync(join(folder, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
}
