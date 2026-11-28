import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stageRuntime } from "../runtime.mjs";

const source = dirname(fileURLToPath(import.meta.url));
// Fedora mounts /tmp in memory. Staging the runtime, two revisions and a rollback needs disk-backed space.
export const packageScratch = process.env.TMPDIR || "/var/tmp";

/** Install this target's dependencies while building so the installed service starts offline. */
export async function stageLinuxPayload(root, tarball) {
  const files = join(root, "usr/lib/open-workspace-server");
  const bundle = join(files, "payload");
  for (const path of [files, join(root, "usr/bin"), join(root, "etc/open-workspace"), join(root, "usr/lib/sysusers.d"), join(root, "usr/lib/tmpfiles.d")]) {
    await mkdir(path, { recursive: true });
  }
  await chmod(join(root, "etc/open-workspace"), 0o750);
  const version = await stageRuntime(bundle, tarball, "linux");
  await copyFile(join(source, "service.mjs"), join(files, "service.mjs"));
  await copyFile(join(source, "open-workspace"), join(root, "usr/bin/open-workspace"));
  await chmod(join(root, "usr/bin/open-workspace"), 0o755);
  await writeFile(join(root, "etc/open-workspace/server.env"), "# Optional workspace settings, read by the service's Node runtime.\n");
  await writeFile(join(root, "usr/lib/sysusers.d/open-workspace.conf"), 'u open-workspace - "Open Workspace" /var/lib/open-workspace /usr/sbin/nologin\n');
  await writeFile(join(root, "usr/lib/tmpfiles.d/open-workspace.conf"), "d /etc/open-workspace 0750 root open-workspace -\nd /var/lib/open-workspace 0700 open-workspace open-workspace -\n");
  return version;
}
