import { chmod, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { readManifest } from "../../scripts/workspace.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const service = join(root, "services/recorder");
const core = createRequire(new URL("../../platform/core/package.json", import.meta.url));

export async function buildRecorder(outDir = join(service, "dist")) {
  // Bundle the service's shared protocol so a clean npm installation needs no workspace links.
  const protocol = "@open-workspace/core/recorder-service";
  await build({
    root: service, configFile: false, envFile: false, publicDir: false,
    resolve: { alias: { [protocol]: core.resolve(protocol) } },
    build: {
      ssr: join(service, "main.ts"), target: "node24", outDir, emptyOutDir: true,
      rollupOptions: { output: { entryFileNames: "recorder.mjs", banner: "#!/usr/bin/env node" } },
    },
  });
  const { name } = readManifest(root, "services/recorder");
  const { version, engines, license } = readManifest(root, ".");
  await chmod(join(outDir, "recorder.mjs"), 0o755);
  await writeFile(join(outDir, "package.json"), JSON.stringify({
    name, version, engines, license, type: "module", bin: { "open-workspace-recorder": "./recorder.mjs" },
  }, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildRecorder();
