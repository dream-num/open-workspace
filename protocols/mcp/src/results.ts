import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { createResultStore } from "@open-workspace/server-core/agent-access";

export { createResultStore, RESULT_LIMIT, textOf } from "@open-workspace/server-core/agent-access";

export const continuation = (cursor: string, length: number) =>
  `This answer was cut to fit. Call workspace_result_continue with cursor "${cursor}" for the next part of ${length} characters.`;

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
