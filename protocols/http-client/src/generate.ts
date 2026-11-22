/*
 * Writes the typed client of one server from its OpenAPI description (X3): a type for each capability's input and
 * output, the map of every capability by its id, the table the client needs at run time, and the tree of nested
 * functions. Each release generates the published package from its own description (build.ts); a program generates
 * one for a server whose modules differ (`open-workspace-client <description> --out <file>`).
 *
 * The description is the one protocols/http serves: each capability is a POST operation whose `operationId` is its
 * id and whose `x-open-workspace` says its kind and how it runs.
 */

type Schema = { [keyword: string]: unknown } | boolean;

export interface Description {
  info?: { title?: string; version?: string };
  paths?: Record<string, Record<string, Operation | undefined>>;
}
interface Operation {
  operationId?: string;
  description?: string;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
  "x-open-workspace"?: { kind?: "query" | "command"; execution?: "inline" | "task"; capability?: string };
}

export interface GenerateOptions {
  /** Where the generated module imports the client from: `./client.ts` beside it when absent. */
  runtime?: string;
}

/** A capability as the description has it. */
interface Described { id: string; kind: "query" | "command"; execution: "inline" | "task"; description: string; input: Schema; output: Schema }

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (name: string) => IDENTIFIER.test(name) ? name : JSON.stringify(name);
const pascal = (id: string) => id.split(/[^A-Za-z0-9]+/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join("");
/** A comment that cannot end early. */
const doc = (text: unknown, indent: string) => typeof text === "string" && text.trim()
  ? `${indent}/** ${text.trim().replaceAll("*/", "*\\/").replace(/\s*\n\s*/g, " ")} */\n` : "";

/** The TypeScript type a JSON Schema describes. What it cannot say is `unknown`, never a guess. */
export function typeOf(schema: Schema | undefined, indent = ""): string {
  if (schema === undefined || schema === true) return "unknown";
  if (schema === false) return "never";
  const ref = schema.$ref;
  if (typeof ref === "string") return ref === "#/components/schemas/Error" ? "ErrorBody" : "unknown";
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join(" | ") || "never";
  for (const keyword of ["anyOf", "oneOf"] as const) {
    if (Array.isArray(schema[keyword])) return (schema[keyword] as Schema[]).map((option) => wrap(typeOf(option, indent))).join(" | ") || "unknown";
  }
  if (Array.isArray(schema.allOf)) return (schema.allOf as Schema[]).map((part) => wrap(typeOf(part, indent))).join(" & ") || "unknown";
  const types = [schema.type].flat().filter((type): type is string => typeof type === "string");
  if (!types.length) return schema.properties ? objectType(schema, indent) : "unknown";
  const union = types.map((type) => {
    switch (type) {
      case "string": return "string";
      case "integer": case "number": return "number";
      case "boolean": return "boolean";
      case "null": return "null";
      case "array": return `${wrap(typeOf(schema.items as Schema | undefined, indent))}[]`;
      case "object": return objectType(schema, indent);
      default: return "unknown";
    }
  });
  if (schema.nullable === true && !union.includes("null")) union.push("null");
  return [...new Set(union)].join(" | ");
}

/** A type in parentheses when it is a union or an intersection at its top, so that `[]`, `|` and `&` bind to all of it. */
function wrap(type: string) {
  let depth = 0;
  let quoted = false;
  for (let at = 0; at < type.length; at++) {
    const letter = type[at];
    if (quoted) {
      if (letter === "\\") at++;
      else if (letter === '"') quoted = false;
    } else if (letter === '"') quoted = true;
    else if ("{([<".includes(letter)) depth++;
    else if ("})]>".includes(letter)) depth--;
    else if (depth === 0 && (letter === "|" || letter === "&")) return `(${type})`;
  }
  return type;
}

function objectType(schema: { [keyword: string]: unknown }, indent: string): string {
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const inner = `${indent}  `;
  const lines = Object.entries(properties).map(([name, property]) =>
    `${doc(typeof property === "object" ? property.description : undefined, inner)}${inner}${key(name)}${required.has(name) ? "" : "?"}: ${typeOf(property, inner)};\n`);
  const extra = schema.additionalProperties;
  // Without named fields an object may hold anything; with them, only what it names unless it says otherwise.
  if (extra === true || (typeof extra === "object" && extra !== null) || (!lines.length && extra === undefined)) {
    lines.push(`${inner}[key: string]: ${typeof extra === "object" && extra !== null ? typeOf(extra as Schema, inner) : "unknown"};\n`);
  }
  return lines.length ? `{\n${lines.join("")}${indent}}` : "Record<string, never>";
}

/** Every capability the description has, in its order. */
export function capabilitiesOf(description: Description): Described[] {
  const found: Described[] = [];
  for (const operations of Object.values(description.paths ?? {})) {
    const operation = operations.post;
    const about = operation?.["x-open-workspace"];
    if (!operation?.operationId || !about) continue;
    found.push({
      id: operation.operationId, kind: about.kind === "query" ? "query" : "command", execution: about.execution === "task" ? "task" : "inline",
      description: operation.description ?? "",
      input: operation.requestBody?.content?.["application/json"]?.schema ?? { type: "object", properties: {} },
      output: operation.responses?.["200"]?.content?.["application/json"]?.schema ?? true,
    });
  }
  return found;
}

type Node = { functions: Map<string, Described>; children: Map<string, Node> };

/** The nested functions as a type: a namespace per part of the ids, a function at the last part. */
function treeType(capabilities: Described[]): string {
  const root: Node = { functions: new Map(), children: new Map() };
  for (const capability of capabilities) {
    const parts = capability.id.split(".");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.children.has(part)) node.children.set(part, { functions: new Map(), children: new Map() });
      node = node.children.get(part)!;
    }
    node.functions.set(parts[parts.length - 1], capability);
  }
  // `call` and `wait` are the client's own, and a name used both ways is reachable through `call` alone, as at run time.
  root.children.delete("call");
  root.children.delete("wait");
  const write = (node: Node, indent: string): string => {
    const inner = `${indent}  `;
    const members = [
      ...[...node.children].filter(([name]) => !node.functions.has(name)).map(([name, child]) => `${inner}${key(name)}: ${write(child, inner)};\n`),
      ...[...node.functions].filter(([name]) => !node.children.has(name)).map(([name, capability]) => {
        const optional = !(typeof capability.input === "object" && Array.isArray(capability.input.required) && capability.input.required.length);
        const type = pascal(capability.id);
        return `${doc(capability.description, inner)}${inner}${key(name)}(input${optional ? "?" : ""}: ${type}Input, options?: CallOptions): Promise<${type}Output>;\n`;
      }),
    ];
    return `{\n${members.join("")}${indent}}`;
  };
  return write(root, "");
}

/** The module of a typed client for the server `description` describes. */
export function generate(description: Description, options: GenerateOptions = {}): string {
  const capabilities = capabilitiesOf(description);
  const runtime = options.runtime ?? "./client.ts";
  const version = description.info?.version ?? "unknown";
  const out: string[] = [
    `// Generated by @open-workspace/client from the description of ${description.info?.title ?? "an Open Workspace server"} ${version}. Do not edit:`,
    "// generate it again from the server's /workspace-api/openapi.json.",
    `import { createClient, withTree, type CallOptions, type CapabilityTable, type ClientOptions, type ErrorBody, type WorkspaceClient } from ${JSON.stringify(runtime)};`,
    `export * from ${JSON.stringify(runtime)};`,
    "",
    "/** The server version this was generated from. */",
    `export const describedVersion = ${JSON.stringify(version)};`,
    "",
  ];
  for (const capability of capabilities) {
    const type = pascal(capability.id);
    out.push(`/** What ${capability.id} takes. */`, `export type ${type}Input = ${typeOf(capability.input)};`);
    out.push(`/** What ${capability.id} answers with${capability.execution === "task" ? ": the task that does the work" : ""}. */`, `export type ${type}Output = ${typeOf(capability.output)};`, "");
  }
  // A type rather than an interface, so that it fits the client's map of any capabilities.
  out.push("/** Every capability of the server, by its id. */", "export type Capabilities = {");
  for (const capability of capabilities) {
    const type = pascal(capability.id);
    out.push(`${doc(capability.description, "  ")}  ${JSON.stringify(capability.id)}: { input: ${type}Input; output: ${type}Output };`);
  }
  out.push("};", "");
  out.push("/** Whether each capability is a command, and whether it runs as a task. */", "export const capabilities = {");
  for (const capability of capabilities) out.push(`  ${JSON.stringify(capability.id)}: { kind: ${JSON.stringify(capability.kind)}, execution: ${JSON.stringify(capability.execution)} },`);
  out.push("} as const satisfies CapabilityTable;", "");
  out.push("/** The capabilities as nested functions: `workspace.drive.folder.create({ name })`. */", `export type CapabilityTree = ${treeType(capabilities)};`, "");
  out.push(
    "/** A client of the server, with every capability typed. */",
    "export type Workspace = WorkspaceClient<Capabilities> & CapabilityTree;",
    "",
    "/** A client of the server: `call(id, input)`, and each capability as `drive.folder.create(input)`. */",
    "export function createWorkspaceClient(options: ClientOptions): Workspace {",
    "  return withTree<Capabilities, CapabilityTree>(createClient<Capabilities>(options, capabilities), capabilities);",
    "}",
    "",
    "/** A refusal's body, as the server sends it. */",
    "export type Refusal = ErrorBody;",
    "",
  );
  return out.join("\n");
}
