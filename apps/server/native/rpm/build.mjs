import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { packageScratch, stageLinuxPayload } from "../linux/payload.mjs";

const spec = fileURLToPath(new URL("./open-workspace.spec", import.meta.url));

export async function packRpm(root, output, version, revision) {
  if (!/^\d+\.\d+\.\d+$/u.test(version) || !/^[1-9][0-9]*$/u.test(revision)) throw new Error("Expected a release version and a positive RPM revision.");
  const work = await mkdtemp(join(packageScratch, "ow-rpmbuild-"));
  try {
    await mkdir(join(work, "SOURCES"));
    await copyFile(fileURLToPath(new URL("../linux/preinstall", import.meta.url)), join(work, "SOURCES/preinstall"));
    execFileSync("rpmbuild", ["-bb", "--define", "_topdir " + work, "--define", "_binary_payload w2.gzdio",
      "--define", "workspace_version " + version, "--define", "workspace_release " + revision, spec],
    { env: { ...process.env, OW_RPM_PAYLOAD: root }, stdio: "inherit" });
    const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
    const file = `open-workspace-server-${version}-${revision}.${arch}.rpm`;
    await mkdir(output, { recursive: true });
    await cp(join(work, "RPMS", arch, file), join(output, file));
    return join(output, file);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    tarball: { type: "string" }, output: { type: "string" }, revision: { type: "string", default: "1" },
  } });
  if (!values.tarball || !values.output) throw new Error("Supply --tarball FILE --output DIRECTORY and optionally --revision NUMBER.");
  const root = await mkdtemp(join(packageScratch, "ow-rpm-root-"));
  try {
    const version = await stageLinuxPayload(root, values.tarball);
    console.log(await packRpm(root, resolve(values.output), version, values.revision));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
