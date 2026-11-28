import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = dirname(fileURLToPath(import.meta.url));
// Fedora mounts /tmp in memory. Staging the runtime, two revisions and a rollback needs disk-backed space.
export const packageScratch = process.env.TMPDIR || "/var/tmp";

/** Install this target's dependencies while building so the installed service starts offline. */
export async function stageLinuxPayload(root, tarball) {
  if (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch) || process.versions.node.split(".")[0] !== "24") {
    throw new Error("Use an official Node 24 Linux x64 or arm64 distribution on the target architecture.");
  }
  const nodeRoot = dirname(dirname(process.execPath));
  const files = join(root, "usr/lib/open-workspace-server");
  const bundle = join(files, "payload");
  for (const path of [join(bundle, "bin"), join(root, "usr/bin"), join(root, "etc/open-workspace"), join(root, "usr/lib/sysusers.d"), join(root, "usr/lib/tmpfiles.d")]) {
    await mkdir(path, { recursive: true });
  }
  await chmod(join(root, "etc/open-workspace"), 0o750);
  await copyFile(process.execPath, join(bundle, "bin/node"));
  await chmod(join(bundle, "bin/node"), 0o755);
  await copyFile(join(nodeRoot, "LICENSE"), join(bundle, "NODE-LICENSE"));
  execFileSync(process.execPath, [join(nodeRoot, "lib/node_modules/npm/bin/npm-cli.js"), "install",
    "--prefix", bundle, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", "--", resolve(tarball)], { stdio: "inherit" });
  // npm's temporary root manifest records the builder's path to the tarball.
  await rm(join(bundle, "package.json"), { force: true });
  await rm(join(bundle, "node_modules/.package-lock.json"), { force: true });
  const manifest = JSON.parse(await readFile(join(bundle, "node_modules/@open-workspace/server/package.json"), "utf8"));
  if (manifest.name !== "@open-workspace/server" || !/^\d+\.\d+\.\d+$/u.test(manifest.version)) throw new Error("Expected a release of @open-workspace/server.");
  await copyFile(join(source, "service.mjs"), join(files, "service.mjs"));
  await copyFile(join(source, "open-workspace"), join(root, "usr/bin/open-workspace"));
  await chmod(join(root, "usr/bin/open-workspace"), 0o755);
  await writeFile(join(root, "etc/open-workspace/server.env"), "# Optional workspace settings, read by the service's Node runtime.\n");
  await writeFile(join(root, "usr/lib/sysusers.d/open-workspace.conf"), 'u open-workspace - "Open Workspace" /var/lib/open-workspace /usr/sbin/nologin\n');
  await writeFile(join(root, "usr/lib/tmpfiles.d/open-workspace.conf"), "d /etc/open-workspace 0750 root open-workspace -\nd /var/lib/open-workspace 0700 open-workspace open-workspace -\n");
  return manifest.version;
}
