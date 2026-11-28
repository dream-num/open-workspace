import { chmod, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { readManifest } from "../../scripts/workspace.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const core = createRequire(new URL("../../platform/core/package.json", import.meta.url));

/** Package the selected optional service without the source checkout's workspace links. */
export async function buildService(kind, output) {
  if (kind !== "media" && kind !== "recorder") throw new Error("Choose media or recorder.");
  const service = join(root, "services", kind);
  const outDir = output ?? join(service, "dist");
  const protocols = kind === "media" ? ["call", "media-service"] : ["recorder-service"];
  const alias = Object.fromEntries(protocols.map(name => {
    const id = "@open-workspace/core/" + name;
    return [id, core.resolve(id)];
  }));
  const manifest = readManifest(root, "services/" + kind);
  const dependencies = { ...manifest.dependencies };
  delete dependencies["@open-workspace/core"];
  const entry = kind + ".mjs";
  await build({
    root: service, configFile: false, envFile: false, publicDir: false,
    resolve: { alias },
    ssr: { external: Object.keys(dependencies) },
    build: {
      ssr: join(service, "main.ts"), target: "node24", outDir, emptyOutDir: true,
      rollupOptions: { output: { entryFileNames: entry, banner: "#!/usr/bin/env node" } },
    },
  });
  const { version, engines, license } = readManifest(root, ".");
  await chmod(join(outDir, entry), 0o755);
  await writeFile(join(outDir, "package.json"), JSON.stringify({
    name: manifest.name, version, engines, license, type: "module", bin: { ["open-workspace-" + kind]: "./" + entry },
    ...(Object.keys(dependencies).length ? { dependencies } : {}),
  }, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildService(process.argv[2]);
