import { createHash } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";

/*
 * Results that fit an agent's context (AGF-020, decision 0035). Over MCP a tool's answer longer than RESULT_LIMIT
 * characters is cut there, marked `truncated`, with a cursor; `workspace.result.continue` takes the cursor and answers
 * with the next part. The endpoint keeps nothing between requests, so the cursor carries the call: a query is run
 * again, and a command is answered again from its idempotency key, which every command called over MCP has
 * (mcp.ts), so continuing never does anything twice. The text is checked against what was cut, so a part never comes
 * from an answer that changed in between.
 */

/** How many characters of an answer one tool result carries, as Univer Workspace's MCP server cuts them. */
export const RESULT_LIMIT = 100_000;

interface Continuation { id: string; input: unknown; key?: string; offset: number; digest: string }

const digestOf = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 22);
const cursorOf = (continuation: Continuation) => Buffer.from(JSON.stringify(continuation)).toString("base64url");

/** A part of an answer: the whole of it, or a part with whether more remains and the cursor of the rest. */
export interface Part { text: string; truncated?: boolean; cursor?: string; length?: number }

/** An answer's text as an agent receives it: itself, or its first part with the cursor of the rest. */
export function cut(text: string, call: Omit<Continuation, "offset" | "digest">, offset = 0, limit = RESULT_LIMIT): Part {
  const part = text.slice(offset, offset + limit);
  const end = offset + part.length;
  if (end >= text.length && offset === 0) return { text };
  return {
    text: part, truncated: end < text.length, length: text.length,
    ...(end < text.length ? { cursor: cursorOf({ ...call, offset: end, digest: digestOf(text) }) } : {}),
  };
}

/** Where the part a cursor asks for starts. */
export const offsetOf = (cursor: string) => (JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Continuation).offset;

/** The note an agent reads under a part that is not the last. */
export const continuation = (cursor: string, length: number, end: number) =>
  `The answer was cut at ${end} of ${length} characters. Call workspace_result_continue with the cursor "${cursor}" for the rest.`;

/** How an output is said as text: text as it is, the rest as JSON. */
export const textOf = (output: unknown) => typeof output === "string" ? output : JSON.stringify(output);

/** `workspace.result.continue`: the next part of an answer cut over MCP. */
export function resultCapabilities(registry: () => CapabilityRegistry): Capability[] {
  const definition: CapabilityDefinition = {
    id: "workspace.result.continue", version: 1, module: "workspace", kind: "query", effect: "none", idempotent: true, openWorld: false,
    execution: "inline", channels: ["mcp"], requires: { scopes: ["read"] }, toolsets: ["core"],
    leftOut: {
      http: "Over HTTP an answer comes whole; only MCP cuts answers to fit an agent's context.",
      cli: "The command line prints an answer whole; only MCP cuts answers to fit an agent's context.",
      automation: "A flow's steps receive answers whole; only MCP cuts answers to fit an agent's context.",
    },
    description: "Continues an answer that was cut because it was longer than 100,000 characters: give the cursor the cut answer ended with, and it answers with the next part, and a cursor again while more remains.",
    input: { type: "object", required: ["cursor"], additionalProperties: false, properties: { cursor: { type: "string", description: "The cursor the cut answer gave." } } },
    output: { type: "object", required: ["text", "truncated"], properties: {
      text: { type: "string" }, truncated: { type: "boolean", description: "Whether more remains after this part." },
      cursor: { type: "string", description: "Where the next part starts, while more remains." }, length: { type: "integer", description: "The whole answer's length in characters." },
    } },
  };
  return [{
    definition,
    async run(input, context) {
      let call: Continuation;
      try {
        call = JSON.parse(Buffer.from(String(input.cursor), "base64url").toString("utf8")) as Continuation;
        if (typeof call.id !== "string" || typeof call.offset !== "number" || typeof call.digest !== "string") throw new Error();
      } catch {
        throw new WorkspaceError("invalid_input", "That cursor is not one this server handed out.", { detail: { fields: ["cursor"] }, hint: "Call the tool again to get its answer from the start." });
      }
      // The call again, as the caller, through the pipeline: a command answers from its key and is not done twice.
      const output = await registry().execute(call.id, call.input, { ...context, ...(call.key ? { idempotencyKey: call.key } : {}) });
      const text = textOf(output);
      if (digestOf(text) !== call.digest) {
        throw new WorkspaceError("conflict", "The answer changed since it was cut, so its parts would not fit together.", { hint: "Call the tool again to get its answer from the start." });
      }
      const part = cut(text, { id: call.id, input: call.input, ...(call.key ? { key: call.key } : {}) }, call.offset);
      return { text: part.text, truncated: part.truncated ?? false, ...(part.cursor ? { cursor: part.cursor } : {}), length: text.length };
    },
  }];
}
