import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { capabilitiesOf, generate, typeOf, type Description } from "./generate.ts";

/* The typed client written from a description (X3): JSON Schema as TypeScript, and a module that compiles. */

test("a JSON Schema becomes the TypeScript type it describes, and what it cannot say is unknown", () => {
  assert.equal(typeOf({ type: "string" }), "string");
  assert.equal(typeOf({ type: ["integer", "null"] }), "number | null");
  assert.equal(typeOf({ enum: ["red", "blue", null] }), '"red" | "blue" | null');
  assert.equal(typeOf({ const: 3 }), "3");
  assert.equal(typeOf({ type: "array", items: { type: ["string", "number"] } }), "(string | number)[]");
  assert.equal(typeOf({ anyOf: [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, { type: "string" }] }), "{\n  a: string;\n} | string");
  assert.equal(typeOf({ type: "object", properties: { "x-y": { type: "boolean", description: "Whether */ ends." } } }), '{\n  /** Whether *\\/ ends. */\n  "x-y"?: boolean;\n}');
  assert.equal(typeOf({ type: "object" }), "{\n  [key: string]: unknown;\n}");
  assert.equal(typeOf({ type: "object", properties: {}, additionalProperties: false }), "Record<string, never>");
  assert.equal(typeOf({ $ref: "#/components/schemas/Error" }), "ErrorBody");
  assert.equal(typeOf({}), "unknown");
  assert.equal(typeOf(undefined), "unknown");
});

const description: Description = {
  info: { title: "Open Workspace server", version: "9.9.9" },
  paths: {
    "/workspace-api/capabilities/notes.note.add": { post: {
      operationId: "notes.note.add", description: "Adds a note. Answers with its id.", "x-open-workspace": { kind: "command", execution: "inline" },
      requestBody: { content: { "application/json": { schema: { type: "object", required: ["text"], properties: { text: { type: "string" }, color: { enum: ["red", "blue"] } } } } } },
      responses: { 200: { content: { "application/json": { schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } } } } } },
    } },
    "/workspace-api/capabilities/notes.note.list": { post: {
      operationId: "notes.note.list", description: "Lists the notes.", "x-open-workspace": { kind: "query", execution: "inline" },
      requestBody: { content: { "application/json": { schema: { type: "object", properties: {} } } } },
      responses: { 200: { content: { "application/json": { schema: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } } } } } },
    } },
    "/workspace-api/capabilities/notes.book.export": { post: {
      operationId: "notes.book.export", description: "Exports the notes as a book.", "x-open-workspace": { kind: "command", execution: "task" },
      requestBody: { content: { "application/json": { schema: { type: "object", properties: { callback: { type: "string", format: "uri" } } } } } },
      responses: { 200: { content: { "application/json": { schema: { type: "object", required: ["id", "state"], properties: { id: { type: "string" }, state: { type: "string" } } } } } } },
    } },
    "/workspace-api/session": { get: { operationId: "session" } },
  },
};

/** The errors TypeScript finds in a module and the program that uses it. */
function typeErrors(files: string[]) {
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
    types: ["node"], typeRoots: [fileURLToPath(new URL("../../../node_modules/@types", import.meta.url))],
    strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true,
  });
  return ts.getPreEmitDiagnostics(program).map((problem) => ts.flattenDiagnosticMessageText(problem.messageText, "\n"));
}

test("the module written from a description types every capability and compiles with a program that uses it", () => {
  assert.deepEqual(capabilitiesOf(description).map(({ id, kind, execution }) => `${id} ${kind} ${execution}`), ["notes.note.add command inline", "notes.note.list query inline", "notes.book.export command task"]);
  const folder = mkdtempSync(join(tmpdir(), "workspace-generated-"));
  try {
    const runtime = fileURLToPath(new URL("./client.ts", import.meta.url));
    const module = generate(description, { runtime });
    assert.match(module, /export const describedVersion = "9\.9\.9";/);
    assert.match(module, /"notes\.note\.list": \{ kind: "query", execution: "inline" \}/);
    writeFileSync(join(folder, "workspace.ts"), module);
    writeFileSync(join(folder, "use.ts"), [
      'import { createWorkspaceClient, type NotesNoteAddOutput } from "./workspace.ts";',
      'const workspace = createWorkspaceClient({ server: "https://workspace.example" });',
      'export const made: Promise<NotesNoteAddOutput> = workspace.notes.note.add({ text: "x", color: "red" }, { idempotencyKey: "k" });',
      'export const listed: Promise<{ id?: string }[]> = workspace.call("notes.note.list");',
      'export const exported = workspace.notes.book.export({ callback: "https://example.com/done" }).then((task) => workspace.wait(task.id));',
      '// @ts-expect-error a color the schema does not list',
      'workspace.notes.note.add({ text: "x", color: "green" });',
      '// @ts-expect-error text is required',
      'workspace.call("notes.note.add", {});',
      "",
    ].join("\n"));
    assert.deepEqual(typeErrors([join(folder, "use.ts")]), []);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
