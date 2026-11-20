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

const text = (value: string) => ({ type: "text" as const, text: value });

/** A capability's output as the content of a tool result: a picture as an image, text as it is, the rest as JSON. */
export function contentOf(output: unknown) {
  if (output instanceof Picture) return [{ type: "image" as const, data: Buffer.from(output.bytes).toString("base64"), mimeType: output.mimeType }];
  return [text(typeof output === "string" ? output : JSON.stringify(output))];
}
