import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { generate, type Description } from "./src/generate.ts";

/*
 * Builds the package as the public registry gets it (X3), from the description of the release it is published with:
 *
 *   node --experimental-strip-types protocols/http-client/build.ts --description dist/release/openapi.json
 *
 * writes dist/: `index.js`, the client typed for every capability of that release, beside `client.js` (the client
 * without types of a release, for clients generated from another server), `generate.js` and `bin.js`, each with its
 * declarations. The release workflow (.github/workflows/release.yml) runs scripts/describe.mjs first and packs
 * the result; nothing here publishes.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const args = process.argv.slice(2);
const at = args.indexOf("--description");
const from = at >= 0 ? args[at + 1] : undefined;
if (!from) {
  process.stderr.write("Name the release's description: --description <openapi.json>, as scripts/describe.mjs writes it.\n");
  process.exit(2);
}
const description = JSON.parse(readFileSync(from, "utf8")) as Description;

// The sources are compiled from a folder of their own, so the repository's type check never sees the generated one.
const staging = mkdtempSync(join(tmpdir(), "workspace-client-"));
const out = join(here, "dist");
try {
  for (const file of ["client.ts", "generate.ts", "bin.ts"]) copyFileSync(join(here, "src", file), join(staging, file));
  // ECMAScript modules, as the package is.
  writeFileSync(join(staging, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(staging, "index.ts"), generate(description, { runtime: "./client.ts" }));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const program = ts.createProgram(["index.ts", "client.ts", "generate.ts", "bin.ts"].map((file) => join(staging, file)), {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts"], types: ["node"], typeRoots: [join(root, "node_modules", "@types")],
    strict: true, skipLibCheck: true, declaration: true, rewriteRelativeImportExtensions: true, allowImportingTsExtensions: true,
    rootDir: staging, outDir: out,
  });
  const result = program.emit();
  const problems = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics];
  if (problems.length) {
    process.stderr.write(ts.formatDiagnosticsWithColorAndContext(problems, { getCanonicalFileName: (name) => name, getCurrentDirectory: () => staging, getNewLine: () => "\n" }));
    process.exit(1);
  }
  chmodSync(join(out, "bin.js"), 0o755);
  process.stdout.write(`Built @open-workspace/client for ${description.info?.version ?? "an unknown version"} into ${out}.\n`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
