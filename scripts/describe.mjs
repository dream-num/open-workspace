// Writes what each release publishes for programs (X3, AGF-007, design/clients.md): the OpenAPI description of the
// HTTP API with every capability's refusals and examples, and the definitions of the events with their schemas, of a
// server with every module this copy installs and accounts on, as `pnpm check` reads it (scripts/capabilities.mjs).
// The release workflow attaches both to the release and builds the TypeScript client from the description
// (protocols/http-client/build.ts). They are not committed: each server also serves its own description, at
// /workspace-api/openapi.json, for the modules it has.
//
// Usage: node --experimental-strip-types scripts/describe.mjs [--out <folder>]   (dist/release by default)
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "./capabilities.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const at = args.indexOf("--out");
const out = resolve(at >= 0 ? args[at + 1] : join(root, "dist", "release"));

const { events, inspected: description } = await loadCatalog([], async (server) =>
  (await server.app.inject({ method: "GET", url: "/workspace-api/openapi.json" })).json());
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "openapi.json"), `${JSON.stringify(description, null, 2)}\n`);
writeFileSync(join(out, "events.json"), `${JSON.stringify({ version: description.info.version, events }, null, 2)}\n`);
const operations = Object.keys(description.paths).filter((path) => path.startsWith("/workspace-api/capabilities/")).length;
console.log(`Described Open Workspace ${description.info.version}: ${operations} capabilities over HTTP and ${events.length} events, in ${out}.`);
