import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import { Picture } from "@open-workspace/server-core/capabilities";

/*
 * How capabilities look as MCP tools. A tool is offered only when its capability is served over MCP and can
 * run now: a client is never shown a tool that would fail for want of setup (AT-37). The catalog, through
 * HTTP, still lists the others with their reasons.
 */

export interface OfferedTool { name: string; id: string; description: string; inputSchema: CatalogEntry["input"] }

export const toolsOf = (catalog: CatalogEntry[]): OfferedTool[] => catalog
  .filter((entry) => entry.channels.includes("mcp") && entry.availability.state === "ready")
  .map((entry) => ({ name: toolName(entry.id), id: entry.id, description: entry.description, inputSchema: entry.input }));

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

/** A capability's output as the content of a tool result: a picture as an image, text as it is, the rest as JSON. */
export function contentOf(output: unknown) {
  if (output instanceof Picture) return [{ type: "image" as const, data: Buffer.from(output.bytes).toString("base64"), mimeType: output.mimeType }];
  return [text(typeof output === "string" ? output : JSON.stringify(output))];
}
