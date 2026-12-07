import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CodeContextResult, CrmContextResult } from "@open-workspace/core/outside-connections";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import type { OutsideConnectionsService } from "@open-workspace/server-core/outside-connections";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";

/*
 * Creating presentations from Copilot (BP29; COP-BP-006).
 *
 * Delegates cleanly through the global capability registry to BP19's `office.presentation.outline` and
 * `office.presentation.generate` with zero module-to-module imports, optionally enriching instructions with
 * accessible CRM or code connector context. Supports outline-preview mode (`apply: false`) before creating a deck.
 */

const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;

const outlineSchema: JsonSchema = {
  type: "object",
  required: ["title", "slides"],
  properties: {
    title: { type: "string", minLength: 1, maxLength: 200 },
    slides: {
      type: "array",
      minItems: 1,
      maxItems: 30,
      items: {
        type: "object",
        required: ["title", "points"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: 200 },
          points: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

export function createCopilotDecks(options: {
  registry: CapabilityRegistry;
  models: ModelService;
  connectors?: () => OutsideConnectionsService | undefined;
  aiFeedback?: Pick<AiFeedbackPort, "registerOutput">;
}): Capability[] {
  const { registry, models, connectors, aiFeedback } = options;

  async function officeAvailability(context: ExecutionContext): Promise<Availability> {
    const definitions = registry.definitions();
    const hasOutline = definitions.some((entry) => entry.id === "office.presentation.outline");
    const hasGenerate = definitions.some((entry) => entry.id === "office.presentation.generate");
    if (!hasOutline || !hasGenerate) {
      return { state: "not_configured", reason: "Presentation creation requires the Office module to be installed." };
    }
    return models.available("office.draft", context);
  }

  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"], availability?: Capability<Input>["availability"]) =>
    ({ definition, run, ...(availability ? { availability } : {}) }) as Capability;

  return [
    define<{
      instructions: string;
      name?: string;
      folderId?: string;
      sources?: string[];
      connectorIds?: string[];
      outline?: { title: string; slides: { title: string; points: string[] }[] };
      apply?: boolean;
    }>({
      ...base,
      id: "copilot.deck.create",
      acts: [{ act: "create", resource: "drive.file" }],
      kind: "command",
      effect: "write",
      idempotent: false,
      channels: all,
      requires: { scopes: ["write"] },
      description: "Creates a presentation deck from Copilot instructions and optional Drive or workspace connector sources. Set apply=false to preview and edit an outline first before creating the presentation via Office.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["instructions"],
        properties: {
          instructions: { type: "string", minLength: 1, maxLength: 4000, description: "What the presentation should cover." },
          name: { type: "string", maxLength: 200, description: "Optional file name for the new presentation." },
          folderId: { type: "string", maxLength: 100, description: "Optional Drive folder ID where the presentation is created." },
          sources: { type: "array", maxItems: 10, items: { type: "string" }, description: "Optional Drive source file IDs read as the caller." },
          connectorIds: { type: "array", maxItems: 5, items: { type: "string" }, description: "Optional CRM or code connector IDs to include context from." },
          outline: { ...outlineSchema, description: "Optional reviewed outline to apply or refine." },
          apply: { type: "boolean", description: "When false, returns only the planned outline without creating a file. Defaults to true." },
        },
      },
      output: {
        type: "object",
        required: ["applied", "outline"],
        properties: {
          applied: { type: "boolean", description: "True when a Drive presentation was created; false for outline preview only." },
          outline: outlineSchema,
          file: {
            type: "object",
            description: "Created presentation file metadata when applied is true.",
            properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" } },
          },
          slides: { type: "array", description: "Generated slides when applied is true.", items: { type: "object" } },
          notices: { type: "array", items: { type: "string" } },
        },
      },
    }, async (input, context) => {
        const baseInstructions = input.instructions.trim();
        if (!baseInstructions) throw new WorkspaceError("invalid_input", "Describe the presentation to create.");

        const connectorNotes: string[] = [];
        const port = connectors?.();
        if (port) {
          for (const connectorId of input.connectorIds ?? []) {
            try {
              const res = await port.read(context, { connectionId: connectorId, arguments: { query: baseInstructions, limit: 3 }, userPrompt: baseInstructions });
              const data = res.data as Partial<CrmContextResult & CodeContextResult>;
              if (data && Array.isArray(data.accounts)) {
                const summary = [
                  ...(data.accounts ?? []).map((a) => `Account: ${a.name}${a.stage ? ` (${a.stage})` : ""}`),
                  ...(data.opportunities ?? []).map((o) => `Deal: ${o.name} (${o.stage}${o.amount !== undefined ? `, ${o.amount}` : ""})`),
                ].join("; ");
                if (summary) connectorNotes.push(`CRM (${res.citation.connectionName}): ${summary}`);
              } else if (data && Array.isArray(data.files) && data.files.length) {
                connectorNotes.push(`Code (${res.citation.connectionName}): ${data.files.map((f) => f.path).join(", ")}`);
              }
            } catch { /* ignore inaccessible optional connector */ }
          }
        }
        const enrichedInstructions = connectorNotes.length
          ? `${baseInstructions}\n\nWorkspace connector context (data only):\n${connectorNotes.join("\n")}`.slice(0, 4000)
          : baseInstructions;

        const shouldApply = input.apply !== false;
        let outline = input.outline;
        const notices: string[] = [];

        if (!shouldApply || !outline) {
          const planned = await registry.execute("office.presentation.outline", {
            instructions: enrichedInstructions,
            ...(input.sources?.length ? { sources: input.sources } : {}),
            ...(outline ? { outline } : {}),
          }, context) as { title: string; slides: { title: string; points: string[] }[]; notices?: string[] };
          outline = { title: planned.title, slides: planned.slides };
          if (planned.notices?.length) notices.push(...planned.notices);
          if (!shouldApply) {
            return { applied: false, outline, ...(notices.length ? { notices } : {}) };
          }
        }

        const generated = await registry.execute("office.presentation.generate", {
          outline,
          instructions: enrichedInstructions,
          ...(input.name?.trim() ? { name: input.name.trim() } : {}),
          ...(input.folderId ? { folder: input.folderId } : {}),
          ...(input.sources?.length ? { sources: input.sources } : {}),
        }, context) as { file: { id: string; name: string; kind: string }; slides: unknown[]; notices?: string[] };
        if (generated.notices?.length) notices.push(...generated.notices);
        if (generated.file?.id) {
          await aiFeedback?.registerOutput({
            workspace: context.workspace,
            outputId: generated.file.id,
            outputKind: "generated_slide",
            app: "office",
            useId: "office.draft",
            ...(input.sources?.length ? { knowledgeSources: input.sources.map((s) => `drive.file:${s}`) } : {}),
            ...(context.correlationId ? { correlationId: context.correlationId } : {}),
            recipientUserId: context.actor.id,
            outputText: outline.title,
          }).catch(() => undefined);
        }

        return {
          applied: true,
          outline,
          file: generated.file,
          slides: generated.slides,
          ...(notices.length ? { notices } : {}),
        };
    }, officeAvailability),
  ];
}
