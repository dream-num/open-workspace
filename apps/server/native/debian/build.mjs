import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { packageScratch, stageLinuxPayload } from "../linux/payload.mjs";

// Build on the target architecture so npm selects the native libraries the service will load.
const { values } = parseArgs({ options: {
  tarball: { type: "string" }, output: { type: "string" }, revision: { type: "string", default: "1" },
} });
if (!values.tarball || !values.output || !/^[1-9][0-9]*$/u.test(values.revision)) {
  throw new Error("Supply --tarball FILE --output DIRECTORY and optionally --revision NUMBER.");
}
const architecture = { arm64: "arm64", x64: "amd64" }[process.arch];
const source = dirname(fileURLToPath(import.meta.url));
const output = resolve(values.output);
const build = await mkdtemp(join(packageScratch, "ow-debian-"));
try {
  const root = join(build, "root");
  const control = join(root, "DEBIAN");
  await mkdir(control, { recursive: true });
  await mkdir(output, { recursive: true });
  const version = await stageLinuxPayload(root, values.tarball) + "-" + values.revision;
  await writeFile(join(control, "control"), [
    "Package: open-workspace-server", "Version: " + version, "Architecture: " + architecture, "Section: web", "Priority: optional",
    "Maintainer: Open Workspace local build <root@localhost>", "Depends: systemd, libc6, libstdc++6, libgcc-s1",
    "Description: Open Workspace server with its Node runtime and systemd service", "",
  ].join("\n"));
  await writeFile(join(control, "conffiles"), "/etc/open-workspace/server.env\n");
  await copyFile(join(source, "../linux/preinstall"), join(control, "preinst"));
  await chmod(join(control, "preinst"), 0o755);
  for (const name of ["postinst", "prerm"]) {
    await copyFile(join(source, name), join(control, name));
    await chmod(join(control, name), 0o755);
  }
  const deb = join(output, `open-workspace-server_${version}_${architecture}.deb`);
  execFileSync("dpkg-deb", ["--root-owner-group", "-Zgzip", "-z2", "--build", root, deb], { stdio: "inherit" });
} finally {
  await rm(build, { recursive: true, force: true });
}
