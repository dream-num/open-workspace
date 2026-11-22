import { toolName, type CapabilityDefinition, type CatalogEntry } from "@open-workspace/core/capability";
import { errorBody, hintFor, type ErrorAdvice, type ErrorBody } from "@open-workspace/core/errors";
import { Picture } from "@open-workspace/server-core/capabilities";

/*
 * How capabilities look as MCP tools. A tool is offered only when its capability is served over MCP and can
 * run now: a client is never shown a tool that would fail for want of setup (AT-37). The catalog, through
 * HTTP, still lists the others with their reasons.
 */

export interface OfferedTool { name: string; id: string; description: string; inputSchema: CatalogEntry["input"]; annotations: ToolAnnotations }

/**
 * What a client is told about a tool before it calls it (MCP's tool annotations, since the 2025-03-26 revision), so
 * that it can ask the person first: whether it only reads, whether it may remove what cannot be brought back, whether
 * calling it again with the same arguments does more, and whether it reaches beyond the workspace (AGF-002).
 */
export interface ToolAnnotations { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }

/** A tool's annotations, from its capability's effect, idempotency and reach; all four on every tool. */
export const annotationsOf = (definition: CapabilityDefinition): ToolAnnotations => ({
  readOnlyHint: definition.effect === "none",
  destructiveHint: definition.effect === "destructive",
  idempotentHint: definition.idempotent,
  // `pnpm check` has every capability here say; one that does not is taken to reach outside, as MCP's own default has it.
  openWorldHint: definition.effect === "external" || (definition.openWorld ?? true),
});

/**
 * The argument a command's tool takes besides its capability's input (AGF-019, AGT-16): an agent whose call timed out
 * sends it again with the same key, and it answers with the first answer instead of doing it twice. MCP has no headers
 * per call, so the key is an argument; the endpoint takes it out before the capability sees the input.
 */
export const IDEMPOTENCY_ARGUMENT = "idempotencyKey";
const idempotencyArgument = {
  type: "string", pattern: "^[A-Za-z0-9._:/-]{1,200}$",
  description: "Names this change: sent again with the same key and arguments within a day, it answers with the first answer and does nothing twice. Give one when you may have to send it again.",
};

/** A tool's arguments: its capability's input, and for a command the idempotency key. */
export function inputSchemaOf(entry: CapabilityDefinition): CatalogEntry["input"] {
  const properties = (entry.input.properties ?? {}) as Record<string, unknown>;
  if (entry.kind !== "command" || IDEMPOTENCY_ARGUMENT in properties) return entry.input;
  return { ...entry.input, properties: { ...properties, [IDEMPOTENCY_ARGUMENT]: idempotencyArgument } };
}

export const toolsOf = (catalog: CatalogEntry[]): OfferedTool[] => catalog
  .filter((entry) => entry.channels.includes("mcp") && entry.availability.state === "ready")
  .map((entry) => ({ name: toolName(entry.id), id: entry.id, description: entry.description, inputSchema: inputSchemaOf(entry), annotations: annotationsOf(entry) }));

/** How many tools one answer to tools/list carries. */
export const TOOLS_PAGE = 50;

/** Thrown for a cursor this server did not hand out. */
export class BadCursor extends Error {}

/**
 * One page of the tools, in the order of their names (MCP-06, AT-38). The cursor names the last tool of the page
 * before, so a page asked for after tools came or went still starts where the last one ended: nothing is listed
 * twice and nothing that stayed is skipped. It is opaque to clients, as the protocol has it.
 */
export function pageOf(tools: OfferedTool[], cursor?: string, size = TOOLS_PAGE): { tools: OfferedTool[]; nextCursor?: string } {
  let after = "";
  if (cursor !== undefined) {
    try {
      const read = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { after?: unknown };
      if (typeof read.after !== "string" || !read.after) throw new Error();
      after = read.after;
    } catch {
      throw new BadCursor("That cursor is not one this server handed out. List the tools again from the start.");
    }
  }
  const ordered = [...tools].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0).filter((tool) => tool.name > after);
  const page = ordered.slice(0, size);
  return ordered.length > size
    ? { tools: page, nextCursor: Buffer.from(JSON.stringify({ after: page[page.length - 1].name })).toString("base64url") }
    : { tools: page };
}

const text = (value: string) => ({ type: "text" as const, text: value });

/** The largest picture a tool result carries itself; a larger one is refused with what to ask for instead (AGF-020). */
export const PICTURE_LIMIT = 1024 * 1024;

/** A capability's output as the content of a tool result: a picture as an image, text as it is, the rest as JSON. */
export function contentOf(output: unknown) {
  if (output instanceof Picture) return [{ type: "image" as const, data: Buffer.from(output.bytes).toString("base64"), mimeType: output.mimeType }];
  return [text(typeof output === "string" ? output : JSON.stringify(output))];
}

/**
 * A refusal as a tool result (AGF-019): `isError`, the message and the hint as text for a client that shows only text,
 * and the whole error, its hint naming tools, as structured content.
 */
export function refusalOf(error: Pick<ErrorBody, "code" | "message"> & ErrorAdvice) {
  // Named one by one: a WorkspaceError's message is not one of its own enumerable fields.
  const { code, message, detail, hint, retryable, retryAfter } = error;
  const body = errorBody({ code, message, detail, retryable, retryAfter, ...(hint ? { hint: hintFor(hint, "mcp") } : {}) });
  return { isError: true, content: [text(body.hint ? `${body.message}\n\nHint: ${body.hint}` : body.message)], structuredContent: body as unknown as Record<string, unknown> };
}
