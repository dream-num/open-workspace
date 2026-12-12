import { chmod, cp, lstat, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { audit, list, notices } from "../../scripts/licenses.mjs";
import { projectLockfileDocument, readManifest } from "../../scripts/workspace.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const core = createRequire(new URL("../../platform/core/package.json", import.meta.url));

/** Package the selected optional service without the source checkout's workspace links. */
export async function buildService(kind, output, standalone = false) {
  if (!["media", "recorder", "speech", "llm"].includes(kind)) throw new Error("Choose media, recorder, speech or llm.");
  if (standalone && kind !== "media") throw new Error("Only media has a separate native worker.");
  const service = join(root, "services", kind);
  const outDir = output ?? join(service, "dist");
  const protocols = { media: ["call", "media-service"], recorder: ["recorder-service"], speech: [], llm: [] }[kind];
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
    ...(standalone && { ssr: { noExternal: true } }),
    build: {
      ssr: join(service, "main.ts"), target: "node24", outDir, emptyOutDir: true,
      rollupOptions: {
        // Optional native modules are supplied to the installed wrapper; the build host may not have them.
        external: standalone ? [] : Object.keys(dependencies),
        output: { entryFileNames: entry, ...(standalone && { format: "es", inlineDynamicImports: true }), banner: "#!/usr/bin/env node" },
      },
    },
  });
  if (standalone || kind === "llm") {
    const listing = list(service, true);
    const refused = audit(listing);
    if (refused.length) throw new Error("Unsupported " + kind + " package licenses: " + refused.join(", "));
    const runtime = kind === "llm" ? "node-llama-cpp" : "mediasoup";
    if (!Object.values(listing).flat().some(pkg => pkg.name === runtime && pkg.versions.includes(dependencies[runtime]))) throw new Error("Install the pinned " + kind + " dependencies before packaging.");
    await writeFile(join(outDir, "third-party-licenses.txt"), notices(listing));
  }
  const { version, engines, license } = readManifest(root, ".");
  await chmod(join(outDir, entry), 0o755);
  const distribution = standalone ? { openWorkspace: { mediaWorkerVersion: dependencies.mediasoup } } : {};
  if (kind === "llm") {
    const modules = join(service, "node_modules");
    const lock = projectLockfileDocument(await readFile(join(service, "pnpm-lock.yaml"), "utf8"));
    if ((await lstat(join(modules, "node-llama-cpp"))).isSymbolicLink() || lock !== projectLockfileDocument(await readFile(join(modules, ".pnpm", "lock.yaml"), "utf8"))) {
      throw new Error("Install the service's frozen production dependencies using the hoisted node linker for this host.");
    }
    await cp(modules, join(outDir, "node_modules"), { recursive: true, verbatimSymlinks: true, filter: path => {
      const parts = relative(modules, path).split(sep);
      return !parts[0].startsWith(".") && !parts.includes(".bin");
    } });
    const { catalog } = await import("../../services/llm/catalog.ts");
    distribution.bundledDependencies = ["node-llama-cpp"];
    distribution.openWorkspace = { llm: { platform: process.platform, arch: process.arch,
      version: dependencies["node-llama-cpp"], weights: catalog.map(model => model.file) } };
  }
  if (kind === "speech") {
    const version = dependencies["sherpa-onnx-node"];
    const lock = await readFile(join(service, "pnpm-lock.yaml"), "utf8");
    const integrity = {};
    for (const [, name, release, digest] of lock.matchAll(/^  (sherpa-onnx-[\w-]+)@([\d.]+):\r?\n    resolution: \{integrity: sha512-([A-Za-z0-9+/=]+)\}/gm)) {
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
