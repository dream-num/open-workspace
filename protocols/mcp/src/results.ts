import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryIdempotency, type IdempotencyRepository } from "@open-workspace/server-core/idempotency";
import { Picture, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";

export const RESULT_LIMIT = 100_000;
const lifetime = 5 * 60_000;
const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
const ownerOf = (c: ExecutionContext) => JSON.stringify([c.workspace, c.actor.kind, c.actor.id, c.delegation?.client, c.delegation?.grant, ...(c.delegation?.task ? [c.delegation.task] : [])]);
export const textOf = (output: unknown) => typeof output === "string" ? output : JSON.stringify(output) ?? "null";
export const continuation = (cursor: string, length: number) =>
  `This answer was cut to fit. Call workspace_result_continue with cursor "${cursor}" for the next part of ${length} characters.`;

export interface Part { text: string; truncated: boolean; cursor?: string; length: number }
interface Grant {
  id: string; input: unknown; secret: string;
  kind: "query" | "command"; text?: string; json?: boolean; digest?: string; pictureDigest?: string; picture?: { bytes: string; mimeType: string };
}

export function createResultStore(store: IdempotencyRepository = memoryIdempotency(), now = Date.now) {
  const sign = (secret: string, id: string, offset: number) => createHmac("sha256", secret).update(id + "." + offset).digest("base64url");
  const ticket = (grant: Grant, id: string, offset: number) => `${id}.${offset}.${sign(grant.secret, id, offset)}`;
  async function keep(grant: Grant, context: ExecutionContext) {
    const id = randomUUID();
    const createdAt = now();
    const saved = await store.atomically(tx => tx.putResult({ workspace: context.workspace, actor: ownerOf(context), key: "mcp|" + id,
      data: JSON.stringify(grant), createdAt, expiresAt: createdAt + lifetime }));
    if (!saved) throw new WorkspaceError("rate_limited", "The workspace's temporary result storage is full.", { hint: "Request a smaller result or try again after the current results expire.", retryAfter: lifetime / 1000 });
    return id;
  }
  async function get(token: string, context: ExecutionContext) {
    const match = /^([0-9a-f-]{36})\.(0|[1-9][0-9]{0,12})\.([a-zA-Z0-9_-]{43})$/.exec(token);
    const invalid = () => new WorkspaceError("invalid_input", "This result address is invalid or has expired.", { hint: "Call the original tool again." });
    if (!match) throw invalid();
    const [, id, at, signature] = match;
    const offset = Number(at);
    const data = await store.readResult(context.workspace, ownerOf(context), "mcp|" + id, now());
    if (!data) throw invalid();
    const grant = JSON.parse(data) as Grant;
    if (signature !== sign(grant.secret, id, offset)) throw invalid();
    return { id, offset, grant };
  }
  const page = (value: string, grant: Grant, id: string, offset: number): Part => {
    let end = Math.min(offset + RESULT_LIMIT, value.length);
    if (end < value.length && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
    return { text: value.slice(offset, end), truncated: end < value.length, ...(end < value.length && { cursor: ticket(grant, id, end) }), length: value.length };
  };
  async function read(grant: Grant, context: ExecutionContext, registry: CapabilityRegistry) {
    // Queries recheck their own resource access. Commands only recheck policy and resource permissions.
    if (grant.kind === "query") return registry.execute(grant.id, grant.input, context);
    const output = grant.picture ? new Picture(Buffer.from(grant.picture.bytes, "base64"), grant.picture.mimeType)
      : grant.json ? JSON.parse(grant.text!) : grant.text;
    await registry.authorizeResult(grant.id, grant.input, context, output);
    return output;
  }
  return {
    async offer(output: unknown, kind: "query" | "command", id: string, input: unknown, context: ExecutionContext, registry: CapabilityRegistry) {
      const result = output instanceof Picture ? output : textOf(output);
      if (typeof result === "string" && result.length <= RESULT_LIMIT) return { text: result };
      if (kind === "command") await registry.authorizeResult(id, input, context, output);
      const grant: Grant = { id, input, kind, secret: randomBytes(32).toString("base64url"),
        ...(typeof result === "string" ? { digest: digest(result), ...(kind === "command" && { text: result, json: typeof output !== "string" }) } :
          { pictureDigest: createHash("sha256").update(result.bytes).digest("hex"), ...(kind === "command" && { picture: { bytes: Buffer.from(result.bytes).toString("base64"), mimeType: result.mimeType } }) }) };
      const key = await keep(grant, context);
      return typeof result === "string" ? page(result, grant, key, 0) : { download: ticket(grant, key, 0) };
    },
    async next(token: string, context: ExecutionContext, registry: CapabilityRegistry) {
      const { id, offset, grant } = await get(token, context);
      if (!grant.digest || !offset) throw new WorkspaceError("invalid_input", "This is not a continuation cursor.");
      const value = textOf(await read(grant, context, registry));
      if (digest(value) !== grant.digest) throw new WorkspaceError("conflict", "The answer has changed.", { hint: "Call the original tool again from the start." });
      return page(value, grant, id, offset);
    },
    async download(token: string, context: ExecutionContext, registry: CapabilityRegistry) {
      const { offset, grant } = await get(token, context);
      if (offset || grant.digest) throw new WorkspaceError("invalid_input", "This is not a download address.");
      const result = await read(grant, context, registry);
      if (!(result instanceof Picture) || createHash("sha256").update(result.bytes).digest("hex") !== grant.pictureDigest) throw new WorkspaceError("conflict", "The binary result has changed. Call the original tool again.");
      return result;
    },
  };
}

export function resultCapabilities(registry: () => CapabilityRegistry, results: ReturnType<typeof createResultStore>): Capability[] {
  const definition: CapabilityDefinition = {
    id: "workspace.result.continue", version: 1, module: "workspace", kind: "query", effect: "none", idempotent: true, openWorld: false,
    acts: [{ act: "read", resource: "workspace.result" }],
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
  return [{ definition, run: (input, context) => results.next(String(input.cursor), context, registry()) }];
}
