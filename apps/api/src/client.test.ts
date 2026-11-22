import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Ajv } from "ajv";
import ts from "typescript";
import { generate, type Description } from "@open-workspace/client/generate";
import type { ClientOptions } from "@open-workspace/client/runtime";
import { readConfig } from "@open-workspace/server-core/config";
import { compose, version } from "./server.ts";

/*
 * The published description and the client generated from it, against the workspace server itself (X3, AGF-007): every
 * capability served over HTTP is described with its refusals and examples, the generated client compiles for all of
 * them, and a command sent twice with one key has one effect and the same answer (AGT-09), also when the first answer
 * never came back (AGT-16).
 */

type Operation = {
  operationId?: string; parameters?: { name: string }[]; "x-open-workspace"?: { kind: string };
  requestBody?: { content: Record<string, { schema: object; examples?: Record<string, { value: unknown }> }> };
  responses?: Record<string, { content?: Record<string, { schema?: object; examples?: Record<string, { value: { code: string } }> }> }>;
};

async function server(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-client-"));
  const workspace = await compose(readConfig({ WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "off", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process" }));
  context.after(async () => { await workspace.close(); rmSync(data, { recursive: true, force: true }); });
  const folder = mkdtempSync(join(tmpdir(), "workspace-generated-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  /** The server through `fetch`, as a program reaches it, without a port. */
  const reach: typeof fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    const answer = await workspace.app.inject({
      method: (init?.method ?? "GET") as "GET", url: pathname, headers: { ...init?.headers as Record<string, string>, host: "127.0.0.1:3010" },
      ...(init?.body ? { payload: String(init.body) } : {}),
    });
    return new Response(answer.body, { status: answer.statusCode, headers: answer.headers as Record<string, string> });
  };
  const description = (await workspace.app.inject("/workspace-api/openapi.json")).json() as { info: { version: string }; paths: Record<string, { post?: Operation }> };
  /** The generated client, written and loaded as a program would. */
  async function generated(options: Partial<ClientOptions> = {}) {
    const file = join(folder, "workspace.ts");
    writeFileSync(file, generate(description as unknown as Description, { runtime: fileURLToPath(import.meta.resolve("@open-workspace/client/runtime")) }));
    const module = await import(pathToFileURL(file).href) as { createWorkspaceClient(options: ClientOptions): Record<string, any>; describedVersion: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
    return { file, module, client: module.createWorkspaceClient({ server: "http://127.0.0.1:3010", fetch: reach, sleep: async () => undefined, ...options }) };
  }
  const capability = async (id: string, input: object) => (await workspace.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input })).json();
  return { description, generated, capability, reach };
}

test("every capability over HTTP is described by its id, with its refusals and examples that fit its schema (X3)", async (context) => {
  const { description, capability } = await server(context);
  assert.equal(description.info.version, version);
  const catalog = await capability("workspace.module.list", {}) as unknown;
  assert.ok(Array.isArray(catalog));
  const ajv = new Ajv({ allowUnionTypes: true, strict: false, validateFormats: false });
  const operations = Object.entries(description.paths).filter(([path]) => path.startsWith("/workspace-api/capabilities/"));
  assert.ok(operations.length > 40, "the server has its modules' capabilities");
  for (const [path, { post }] of operations) {
    const id = path.split("/").pop()!;
    assert.equal(post?.operationId, id);
    const about = post!["x-open-workspace"]!;
    assert.equal(post!.parameters!.some((parameter) => parameter.name === "Idempotency-Key"), about.kind === "command", `${id}: a command takes a key`);
    const statuses = Object.keys(post!.responses ?? {});
    for (const status of ["200", "400", "401", "403", "500", "503"]) assert.ok(statuses.includes(status), `${id} describes ${status}`);
    for (const status of statuses.filter((each) => each !== "200")) {
      const examples = Object.values(post!.responses![status].content!["application/json"].examples ?? {});
      assert.ok(examples.length && examples.every((example) => example.value.code), `${id}: ${status} has an example of each refusal`);
    }
    const body = post!.requestBody!.content["application/json"];
    for (const [name, example] of Object.entries(body.examples ?? {})) {
      assert.ok(ajv.validate(body.schema, example.value), `${id} ${name}: ${ajv.errorsText()}`);
    }
    assert.ok(Object.keys(body.examples ?? {}).length, `${id} has an example`);
  }
});

test("the client generated from the description compiles for every capability, and says the version it was made from", async (context) => {
  const { generated } = await server(context);
  const { file, module } = await generated();
  assert.equal(module.describedVersion, version);
  const use = join(file, "..", "use.ts");
  writeFileSync(use, [
    'import { createWorkspaceClient } from "./workspace.ts";',
    'const workspace = createWorkspaceClient({ server: "https://workspace.example" });',
    'export const made = workspace.drive.folder.create({ name: "Plans" }, { idempotencyKey: "plans-1" }).then((folder) => folder.id);',
    'export const listed = workspace.call("drive.file.list", {}).then((files) => files.map((file) => file.name));',
    "// @ts-expect-error a folder needs its name",
    "workspace.drive.folder.create({});",
    "",
  ].join("\n"));
  const program = ts.createProgram([use], {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
    types: ["node"], typeRoots: [fileURLToPath(new URL("../../../node_modules/@types", import.meta.url))], strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true,
  });
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((problem) => `${problem.file?.fileName ?? ""}: ${ts.flattenDiagnosticMessageText(problem.messageText, "\n")}`), []);
});

test("the generated client sends a command twice with one idempotency key: one effect, the same answer twice (AGT-09)", async (context) => {
  const { generated, capability } = await server(context);
  const { client } = await generated();
  const first = await client.drive.folder.create({ name: "Plans" }, { idempotencyKey: "plans-2026" });
  const second = await client.drive.folder.create({ name: "Plans" }, { idempotencyKey: "plans-2026" });
  assert.deepEqual(second, first);
  const files = await capability("drive.file.list", {}) as { id: string; name: string }[];
  assert.deepEqual(files.filter((entry) => entry.name === "Plans").map((entry) => entry.id), [first.id]);
  // The same key for another call is refused, and says what to do.
  await assert.rejects(client.call("drive.folder.create", { name: "Other plans" }, { idempotencyKey: "plans-2026" }), (error: { code: string; hint?: string; status: number }) => {
    assert.equal(error.code, "conflict");
    assert.equal(error.status, 409);
    assert.match(error.hint ?? "", /new idempotency key/);
    return true;
  });
});

test("a create call whose answer is lost is sent again with its key: one document, and the second answer is the first's (AGT-16)", async (context) => {
  const { generated, capability, reach } = await server(context);
  let lost: unknown;
  let attempts = 0;
  // The first answer is lost on the way back, as a timeout loses it; the call itself was done.
  const flaky: typeof fetch = async (url, init) => {
    attempts++;
    const answer = await reach(url, init);
    if (attempts === 1) {
      lost = await answer.json();
      throw new TypeError("The operation was aborted due to timeout");
    }
    return answer;
  };
  const { client } = await generated({ fetch: flaky });
  const made = await client.office.document.create({ kind: "doc", name: "Launch brief" });
  assert.equal(attempts, 2);
  assert.deepEqual(made, lost);
  const files = await capability("drive.file.list", {}) as { name: string }[];
  assert.equal(files.filter((entry) => entry.name === "Launch brief").length, 1);
});
