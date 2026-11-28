import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { stageRuntime } from "../runtime.mjs";

const source = dirname(fileURLToPath(import.meta.url));
export const identifier = "org.open-workspace.server.pkg";
export const support = "/Library/Application Support/Open Workspace Server";

export async function packMac(root, output, version, revision) {
  if (!/^\d+\.\d+\.\d+$/u.test(version) || !/^[1-9][0-9]*$/u.test(revision)) throw new Error("Expected a release version and a positive package revision.");
  const scripts = await mkdtemp(join(tmpdir(), "ow-pkg-scripts-"));
  try {
    for (const name of ["preinstall", "postinstall"]) {
      await copyFile(join(source, name), join(scripts, name));
      await chmod(join(scripts, name), 0o755);
    }
    await mkdir(output, { recursive: true });
    const path = join(output, `open-workspace-server-${version}-${revision}-${process.arch}.pkg`);
    execFileSync("/usr/bin/pkgbuild", ["--root", root, "--scripts", scripts, "--install-location", "/", "--ownership", "recommended",
      "--identifier", identifier, "--version", version + "." + revision, path], { stdio: "inherit" });
    return path;
  } finally { await rm(scripts, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    tarball: { type: "string" }, output: { type: "string" }, revision: { type: "string", default: "1" },
  } });
  if (!values.tarball || !values.output) throw new Error("Supply --tarball FILE --output DIRECTORY and optionally --revision NUMBER.");
  const root = await mkdtemp(join(tmpdir(), "ow-macos-root-"));
  try {
    const files = join(root, support, "Package");
    const version = await stageRuntime(join(files, "payload"), values.tarball, "darwin");
    for (const name of ["service.mjs", "open-workspace"]) await copyFile(join(source, name), join(files, name));
    await chmod(join(files, "open-workspace"), 0o755);
    const bin = join(root, "usr/local/bin");
    await mkdir(bin, { recursive: true });
    await symlink(join(support, "Package/open-workspace"), join(bin, "open-workspace"));
    console.log(await packMac(root, resolve(values.output), version, values.revision));
  } finally { await rm(root, { recursive: true, force: true }); }
}
