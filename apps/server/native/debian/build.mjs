import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Build on the target architecture so npm selects the native libraries the service will load.
const { values } = parseArgs({ options: {
  tarball: { type: "string" }, output: { type: "string" }, revision: { type: "string", default: "1" },
} });
if (!values.tarball || !values.output || !/^[1-9][0-9]*$/u.test(values.revision)) {
  throw new Error("Supply --tarball FILE --output DIRECTORY and optionally --revision NUMBER.");
}
const architecture = { arm64: "arm64", x64: "amd64" }[process.arch];
if (process.platform !== "linux" || !architecture || process.versions.node.split(".")[0] !== "24") {
  throw new Error("Use an official Node 24 Linux x64 or arm64 distribution on the target architecture.");
}
const source = dirname(fileURLToPath(import.meta.url));
const nodeRoot = dirname(dirname(process.execPath));
const output = resolve(values.output);
const build = await mkdtemp(join(tmpdir(), "ow-debian-"));
try {
  const root = join(build, "root");
  const files = join(root, "usr/lib/open-workspace-server");
  const bundle = join(files, "payload");
  const control = join(root, "DEBIAN");
  for (const path of [control, join(bundle, "bin"), join(root, "usr/bin"), join(root, "etc/open-workspace"), join(root, "usr/lib/sysusers.d"), join(root, "usr/lib/tmpfiles.d"), output]) {
    await mkdir(path, { recursive: true });
  }
  await chmod(join(root, "etc/open-workspace"), 0o750);
  await copyFile(process.execPath, join(bundle, "bin/node"));
  await chmod(join(bundle, "bin/node"), 0o755);
  await copyFile(join(nodeRoot, "LICENSE"), join(bundle, "NODE-LICENSE"));
  execFileSync(process.execPath, [join(nodeRoot, "lib/node_modules/npm/bin/npm-cli.js"), "install",
    "--prefix", bundle, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", "--", resolve(values.tarball)], { stdio: "inherit" });
  // npm's temporary root manifest records the builder's path to the tarball.
  await rm(join(bundle, "package.json"), { force: true });
  await rm(join(bundle, "node_modules/.package-lock.json"), { force: true });
  const manifest = JSON.parse(await readFile(join(bundle, "node_modules/@open-workspace/server/package.json"), "utf8"));
  if (manifest.name !== "@open-workspace/server" || !/^\d+\.\d+\.\d+$/u.test(manifest.version)) throw new Error("Expected a release of @open-workspace/server.");
  const version = manifest.version + "-" + values.revision;
  await copyFile(join(source, "service.mjs"), join(files, "service.mjs"));
  await copyFile(join(source, "open-workspace"), join(root, "usr/bin/open-workspace"));
  await chmod(join(root, "usr/bin/open-workspace"), 0o755);
  await writeFile(join(root, "etc/open-workspace/server.env"), "# Optional workspace settings, read by the service's Node runtime.\n");
  await writeFile(join(root, "usr/lib/sysusers.d/open-workspace.conf"), 'u open-workspace - "Open Workspace" /var/lib/open-workspace /usr/sbin/nologin\n');
  await writeFile(join(root, "usr/lib/tmpfiles.d/open-workspace.conf"), "d /etc/open-workspace 0750 root open-workspace -\nd /var/lib/open-workspace 0700 open-workspace open-workspace -\n");
  await writeFile(join(control, "control"), [
    "Package: open-workspace-server", "Version: " + version, "Architecture: " + architecture, "Section: web", "Priority: optional",
    "Maintainer: Open Workspace local build <root@localhost>", "Depends: systemd, libc6, libstdc++6, libgcc-s1",
    "Description: Open Workspace server with its Node runtime and systemd service", "",
  ].join("\n"));
  await writeFile(join(control, "conffiles"), "/etc/open-workspace/server.env\n");
  for (const name of ["postinst", "prerm"]) {
    await copyFile(join(source, name), join(control, name));
    await chmod(join(control, name), 0o755);
  }
  const deb = join(output, `open-workspace-server_${version}_${architecture}.deb`);
  execFileSync("dpkg-deb", ["--root-owner-group", "-Zgzip", "-z2", "--build", root, deb], { stdio: "inherit" });
} finally {
  await rm(build, { recursive: true, force: true });
}
