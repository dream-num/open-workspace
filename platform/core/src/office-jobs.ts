import type { CapabilityDefinition } from "./capability.ts";

/** Public, additive asynchronous entry points for the existing headless Office capabilities. */
export const officeJobCapabilities = {
  submit: {
    id: "office.tool.submit", version: 1, module: "office", kind: "command", effect: "write", execution: "inline", openWorld: false, idempotent: false,
    acts: [{ act: "edit", resource: "drive.file" }],
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
    description: "Queues a headless Office document tool and immediately returns its task ID. Editing a Drive file is the widest act these tools perform, so submission declares that act. The original tool's permissions apply. Follow or cancel it with workspace.task.get or workspace.task.cancel, then read its authorized result with office.tool.result.",
    input: { type: "object", additionalProperties: false, required: ["capability", "input"], properties: {
      capability: { type: "string", description: "The ID of an installed Office document creation, reading or editing capability." },
      input: { type: "object", description: "The target capability's ordinary input." },
    } },
    output: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
  },
  result: {
    id: "office.tool.result", version: 1, module: "office", kind: "query", effect: "none", execution: "inline", openWorld: false, idempotent: true,
    acts: [{ act: "read", resource: "workspace.task" }],
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
    description: "Returns the Office tool's value on success or its error details on failure. Both require the original caller and app grant, and current access to the document. Use workspace.task.get for scheduling status.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "The Office task ID returned by office.tool.submit." } } },
    output: { type: "object", additionalProperties: false, required: ["value"], properties: { value: { description: "The original Office capability's response." } } },
  },
} satisfies Record<"submit" | "result", CapabilityDefinition>;
