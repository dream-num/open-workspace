import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ServiceDisplay } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { indexingTargetProperties, indexingStateSchema, type IndexingTarget } from "@open-workspace/core/knowledge";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { IndexingControls } from "@open-workspace/server-core/knowledge";

const object = (properties: Record<string, JsonSchema>, required: string[] = []) => ({ type: "object" as const, properties, required, additionalProperties: false });
const base = { version: 1, module: "admin", execution: "inline", idempotent: true, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, openWorld: false } as const;
const read = { ...base, kind: "query", effect: "none", requires: { scopes: ["read"] } } as const;
const text = { type: "string" } as const;

const displaySchema: JsonSchema = {
  type: "object", required: ["name"],
  properties: { name: text, translations: { type: "object", additionalProperties: text } },
};

export function indexingCapabilities(controls: IndexingControls | undefined, labels?: Readonly<Record<string, ServiceDisplay>>): Capability[] {
  if (!controls) return [];
  const entry = <T>(definition: CapabilityDefinition, run: (input: T, context: ExecutionContext) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });
  return [
    entry({ ...read, id: "admin.indexing.modules", description: "Lists the installed content sources whose indexing this organization can control.",
    acts: [{ act: "read", resource: "admin.indexing" }],
      input: object({}), output: { type: "array", items: object({ module: text, display: displaySchema, placeTypes: { type: "array", items: text } }, ["module", "placeTypes"]) } },
    async (_input, context) => (await controls.modules(context)).map((item) => ({
      ...item, ...(labels?.[item.module] ? { display: labels[item.module] } : {}),
    }))),
    entry<IndexingTarget>({ ...read, id: "admin.indexing.get", description: "Reads one indexing switch, its effective state including parent scopes, and the version for editing.",
    acts: [{ act: "read", resource: "admin.indexing" }],
      input: object(indexingTargetProperties, ["module"]), output: indexingStateSchema }, controls.inspect),
    entry<IndexingTarget & { enabled: boolean; expectedVersion: number; expectedWorkspace: string }>({ ...base, kind: "command", effect: "write", requires: { scopes: ["write"] },
      id: "admin.indexing.change", description: "Changes indexing for one module or place. Turning it off removes its indexed text and vectors immediately.",
      acts: [{ act: "set_policy", resource: "admin.indexing" }],
      input: object({ ...indexingTargetProperties, enabled: { type: "boolean" }, expectedVersion: { type: "integer", minimum: 0 }, expectedWorkspace: { type: "string", minLength: 1 } },
        ["module", "enabled", "expectedVersion", "expectedWorkspace"]), output: indexingStateSchema },
    (input, context) => {
      if (input.expectedWorkspace !== context.workspace) throw new WorkspaceError("conflict", "The active organization changed. Reload its settings.");
      return controls.change({ module: input.module, ...(input.place ? { place: input.place } : {}) }, input.enabled, input.expectedVersion, context);
    }),
  ];
}
