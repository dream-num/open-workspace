import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString } from "openapi-typescript";

const root = fileURLToPath(new URL("..", import.meta.url));
const client = join(root, "packages/client");

/** Capture the release server's registered routes, including capabilities contributed only with accounts enabled. */
async function releaseDocument() {
  const { compose } = await import("../apps/api/src/server.ts");
  const { readConfig } = await import("../platform/server-core/src/config.ts");
  const data = await mkdtemp(join(tmpdir(), "workspace-openapi-"));
  try {
    const server = await compose(readConfig({
      WORKSPACE_DATA: data, WORKSPACE_AUTH: "oidc", WORKSPACE_URL: "http://127.0.0.1:4999",
      WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace",
      WORKSPACE_WORKER: "off", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    }));
    try {
      const response = await server.app.inject({ method: "GET", url: "/workspace-api/openapi.json" });
      if (response.statusCode !== 200) throw new Error(`OpenAPI request returned HTTP ${response.statusCode}.`);
      return response.json();
    } finally {
      await server.close();
    }
  } finally {
    await rm(data, { recursive: true, force: true });
  }
}

const input = process.argv.slice(2);
if (input.length > 1) throw new Error("Usage: pnpm build:client [openapi.json]");
const document = input.length ? JSON.parse(await readFile(input[0], "utf8")) : await releaseDocument();
const schema = astToString(await openapiTS(document, { alphabetize: true }));
await writeFile(join(client, "src/schema.ts"), schema);
execFileSync(process.execPath, [fileURLToPath(new URL("bin/tsrs", import.meta.resolve("tsrs/package.json"))), "-p", join(client, "tsconfig.json")], { stdio: "inherit" });
await mkdir(join(client, "dist"), { recursive: true });
await writeFile(join(client, "dist/openapi.json"), JSON.stringify(document, null, 2) + "\n");
