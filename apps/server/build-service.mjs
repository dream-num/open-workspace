import { chmod, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { audit, list, notices } from "../../scripts/licenses.mjs";
import { readManifest } from "../../scripts/workspace.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const core = createRequire(new URL("../../platform/core/package.json", import.meta.url));

/** Package the selected optional service without the source checkout's workspace links. */
export async function buildService(kind, output, standalone = false) {
  if (!["media", "recorder", "speech"].includes(kind)) throw new Error("Choose media, recorder or speech.");
  if (standalone && kind !== "media") throw new Error("Only media has a separate native worker.");
  const service = join(root, "services", kind);
  const outDir = output ?? join(service, "dist");
  const protocols = { media: ["call", "media-service"], recorder: ["recorder-service"], speech: [] }[kind];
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
    ssr: standalone ? { noExternal: true } : { external: Object.keys(dependencies) },
    build: {
      ssr: join(service, "main.ts"), target: "node24", outDir, emptyOutDir: true,
      rollupOptions: { output: { entryFileNames: entry, ...(standalone && { format: "es", inlineDynamicImports: true }), banner: "#!/usr/bin/env node" } },
    },
  });
  if (standalone) {
    const listing = list(service, true, true);
    const refused = audit(listing);
    if (refused.length) throw new Error("Unsupported media package licenses: " + refused.join(", "));
    if (!Object.values(listing).flat().some(pkg => pkg.name === "mediasoup" && pkg.versions.includes(dependencies.mediasoup))) throw new Error("Install the pinned media dependencies before packaging.");
    await writeFile(join(outDir, "third-party-licenses.txt"), notices(listing));
  }
  const { version, engines, license } = readManifest(root, ".");
  await chmod(join(outDir, entry), 0o755);
  const distribution = standalone ? { openWorkspace: { mediaWorkerVersion: dependencies.mediasoup } } : {};
  if (kind === "speech") {
    const version = dependencies["sherpa-onnx-node"];
    const lock = await readFile(join(service, "pnpm-lock.yaml"), "utf8");
    const integrity = {};
    for (const [, name, release, digest] of lock.matchAll(/^  (sherpa-onnx-[\w-]+)@([\d.]+):\n    resolution: \{integrity: sha512-([A-Za-z0-9+/=]+)\}/gm)) {
      if (release === version) integrity[name] = digest;
    }
    if (!integrity["sherpa-onnx-node"]) throw new Error("No integrity found for the pinned speech runtime.");
    distribution.openWorkspace = { speech: { version, integrity } };
  }
  if (!standalone && Object.keys(dependencies).length) distribution.dependencies = dependencies;
  await writeFile(join(outDir, "package.json"), JSON.stringify({
    name: manifest.name, version, engines, license, type: "module", bin: { ["open-workspace-" + kind]: "./" + entry },
    ...distribution,
  }, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildService(process.argv[2], undefined, process.argv.includes("--standalone"));
