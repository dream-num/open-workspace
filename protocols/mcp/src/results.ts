import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { Picture, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";

export const RESULT_LIMIT = 100_000;
const lifetime = 5 * 60_000;
const capacity = 32 * 1024 * 1024;
const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
const ownerOf = (c: ExecutionContext) => JSON.stringify([c.workspace, c.actor.kind, c.actor.id, c.delegation?.client, c.delegation?.grant]);
export const textOf = (output: unknown) => typeof output === "string" ? output : JSON.stringify(output);
export const continuation = (cursor: string, length: number) =>
  `This answer was cut to fit. Call workspace_result_continue with cursor "${cursor}" for the next part of ${length} characters.`;

export interface Part { text: string; truncated: boolean; cursor?: string; length: number }
interface Grant {
  id: string; input: unknown; owner: string; expires: number; size: number;
  kind: "query" | "command"; text?: string; digest?: string; pictureDigest?: string; picture?: Picture;
}

/** Each composed server owns its short-lived grants. Requests can only continue an answer already produced for that principal. */
export function createResultStore(now = Date.now) {
  const grants = new Map<string, Grant>();
  const secret = randomBytes(32);
  let bytes = 0;
  const sign = (id: string, offset: number) => createHmac("sha256", secret).update(id + "." + offset).digest("base64url");
  const ticket = (id: string, offset: number) => `${id}.${offset}.${sign(id, offset)}`;
  function keep(grant: Grant) {
    if (grant.size > capacity) throw new WorkspaceError("unavailable", "This answer exceeds the server's temporary result storage.", { hint: "Ask for a smaller range or a narrower query." });
    for (const [id, old] of grants) {
      if (old.expires > now() && grants.size < 1024 && bytes + grant.size <= capacity) break;
      grants.delete(id);
      bytes -= old.size;
    }
    const id = randomUUID();
    grants.set(id, grant);
    bytes += grant.size;
    return id;
  }
  function get(token: string, context: ExecutionContext) {
    const [id, at, signature, extra] = token.split(".");
    const offset = Number(at);
    const grant = grants.get(id);
    if (extra || !Number.isSafeInteger(offset) || offset < 0 || !grant || signature !== sign(id, offset) ||
        grant.expires <= now() || grant.owner !== ownerOf(context)) throw new WorkspaceError("invalid_input", "This result address is invalid or has expired.", { hint: "Call the original tool again." });
    return { id, offset, grant };
  }
  const page = (value: string, id: string, offset: number): Part => {
    const text = value.slice(offset, offset + RESULT_LIMIT);
    const end = offset + text.length;
    return { text, truncated: end < value.length, ...(end < value.length && { cursor: ticket(id, end) }), length: value.length };
  };
  async function read(grant: Grant, context: ExecutionContext, registry: CapabilityRegistry) {
    // Queries recheck their own resource access. Commands only recheck policy and resource permissions.
    if (grant.kind === "query") return registry.execute(grant.id, grant.input, context);
    const checked = await registry.check(grant.id, grant.input, context);
    if (checked.refusal) throw new WorkspaceError(checked.refusal.code, checked.refusal.message);
    if (checked.findings.length) throw new WorkspaceError("forbidden", checked.findings[0].message);
    return grant.picture ?? grant.text;
  }
  return {
    offer(result: string | Picture, kind: "query" | "command", id: string, input: unknown, context: ExecutionContext) {
      if (typeof result === "string" && result.length <= RESULT_LIMIT) return { text: result };
      const size = Buffer.byteLength(JSON.stringify(input)) + (kind === "command" ? (typeof result === "string" ? Buffer.byteLength(result) : result.bytes.byteLength) : 0);
      const key = keep({ id, input, owner: ownerOf(context), kind, expires: now() + lifetime, size,
        ...(typeof result === "string" ? { digest: digest(result), ...(kind === "command" && { text: result }) } : { pictureDigest: createHash("sha256").update(result.bytes).digest("hex"), ...(kind === "command" && { picture: result }) }) });
      return typeof result === "string" ? page(result, key, 0) : { download: ticket(key, 0) };
    },
    async next(token: string, context: ExecutionContext, registry: CapabilityRegistry) {
      const { id, offset, grant } = get(token, context);
      if (!grant.digest || !offset) throw new WorkspaceError("invalid_input", "This is not a continuation cursor.");
      const value = textOf(await read(grant, context, registry));
      if (digest(value) !== grant.digest) throw new WorkspaceError("conflict", "The answer has changed.", { hint: "Call the original tool again from the start." });
      return page(value, id, offset);
    },
    async download(token: string, context: ExecutionContext, registry: CapabilityRegistry) {
      const { offset, grant } = get(token, context);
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
