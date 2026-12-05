import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { modelAllowances, type ModelAllowance } from "@open-workspace/server-core/models";
import type { ModelAllowanceLimit, ModelsRepository } from "./repository.ts";

/*
 * Organization AI usage allowances (BP19; GEN-013, GEN-014, GEN-AT-11). Each allowance Google lists for the built
 * Business Plus AI features is an organization setting with Google's published number as its default, held against
 * the usage the models module records per person and period (UTC calendar month or day). Reaching an allowance
 * refuses the request with the allowance's name, its number and the day it starts again.
 */

export type AllowancePeriod = "month" | "day";

export interface AllowanceDefinition {
  id: ModelAllowance;
  key: string;
  name: string;
  period: AllowancePeriod;
  default: number;
  label: string;
  description: string;
}

export const allowanceKeys = {
  docStyleImitation: "models.allowance.docStyleImitation",
  imageGeneration: "models.allowance.imageGeneration",
  presentationGeneration: "models.allowance.presentationGeneration",
  sheetGeneration: "models.allowance.sheetGeneration",
  sheetCanvas: "models.allowance.sheetCanvas",
  pdfSpokenSummary: "models.allowance.pdfSpokenSummary",
  driveOrganize: "models.allowance.driveOrganize",
} as const satisfies Record<ModelAllowance, string>;

export const allowanceDefinitions: readonly AllowanceDefinition[] = [{
  id: "docStyleImitation",
  key: allowanceKeys.docStyleImitation,
  name: "Imitate document formatting or writing style",
  period: "month",
  default: 30,
  label: "AI allowances: imitate document formatting or writing style (per month)",
  description: "How many times each person may draft a document imitating a sample document's structure or writing style in a calendar month (UTC). 30 by default, Google Workspace Business Plus's published monthly allowance. Set to 0 to pause.",
}, {
  id: "imageGeneration",
  key: allowanceKeys.imageGeneration,
  name: "Image generation",
  period: "month",
  default: 30,
  label: "AI allowances: image generation (per month)",
  description: "How many images each person may generate through image models in a calendar month (UTC). 30 by default, Google Workspace Business Plus's published monthly allowance for shared premium image generation. Set to 0 to pause.",
}, {
  id: "presentationGeneration",
  key: allowanceKeys.presentationGeneration,
  name: "Generate presentations",
  period: "day",
  default: 20,
  label: "AI allowances: generate presentations (per day)",
  description: "How many presentations each person may generate from an approved outline in a calendar day (UTC). 20 by default, Google Workspace Business Plus's published daily allowance. Set to 0 to pause.",
}, {
  id: "sheetGeneration",
  key: allowanceKeys.sheetGeneration,
  name: "Generate and revise spreadsheets",
  period: "month",
  default: 100,
  label: "AI allowances: generate and revise spreadsheets (per month)",
  description: "How many times each person may generate or revise spreadsheets with a model in a calendar month (UTC). 100 by default, Google Workspace Business Plus's published monthly allowance. Set to 0 to pause.",
}, {
  id: "sheetCanvas",
  key: allowanceKeys.sheetCanvas,
  name: "Create a spreadsheet canvas",
  period: "month",
  default: 60,
  label: "AI allowances: create a spreadsheet canvas (per month)",
  description: "How many times each person may generate or refine a spreadsheet canvas with a model in a calendar month (UTC). 60 by default, Google Workspace Business Plus's published monthly allowance. Set to 0 to pause.",
}, {
  id: "pdfSpokenSummary",
  key: allowanceKeys.pdfSpokenSummary,
  name: "Spoken summary of a PDF",
  period: "day",
  default: 20,
  label: "AI allowances: spoken summary of a PDF (per day)",
  description: "How many spoken audio summaries of PDF files each person may generate in a calendar day (UTC). 20 by default, Google Workspace Business Plus's published daily allowance. Set to 0 to pause.",
}, {
  id: "driveOrganize",
  key: allowanceKeys.driveOrganize,
  name: "Organize Drive files with a model",
  period: "month",
  default: 30,
  label: "AI allowances: organize Drive files with a model (per month)",
  description: "How many times each person may preview an AI-assisted organization plan for Drive files in a calendar month (UTC). 30 by default, Google Workspace Business Plus's published monthly allowance. Set to 0 to pause.",
}];

const byId = new Map<ModelAllowance, AllowanceDefinition>(allowanceDefinitions.map((entry) => [entry.id, entry]));

export function allowanceOf(id: ModelAllowance): AllowanceDefinition {
  const found = byId.get(id);
  if (!found) throw new WorkspaceError("not_found", `Unknown AI allowance: ${id}.`);
  return found;
}

export const allowanceSettingKeys = allowanceDefinitions.map((entry) => entry.key);

export const allowanceSettings: ServerConfigDefinition[] = allowanceDefinitions.map((entry) => ({
  key: entry.key,
  version: 1,
  type: "integer",
  minimum: 0,
  maximum: 1_000_000,
  default: entry.default,
  scopes: ["organization"],
  effect: "live",
  label: entry.label,
  description: entry.description,
}));

export interface AllowanceWindow {
  periodStart: number;
  resetsAt: number;
  resetDate: string;
  resetDay: string;
}

const dayFormat = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** Computes the [periodStart, resetsAt) UTC bounds and formatted reset day for an allowance period. */
export function allowanceWindow(period: AllowancePeriod, at: number): AllowanceWindow {
  const date = new Date(at);
  const periodStart = period === "month"
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
    : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const resetsAt = period === "month"
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
    : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  const resetDate = new Date(resetsAt).toISOString().slice(0, 10);
  const resetDay = dayFormat.format(resetsAt);
  return { periodStart, resetsAt, resetDate, resetDay };
}

/** Builds a structured 429 refusal naming the allowance, its number and the day it starts again (GEN-013, GEN-AT-11). */
export function allowanceRefused(id: ModelAllowance, limit: number, used: number, at: number, providerContacted = false): WorkspaceError {
  const definition = allowanceOf(id);
  const window = allowanceWindow(definition.period, at);
  const cadence = definition.period === "month" ? "monthly" : "daily";
  const per = definition.period === "month" ? "per month" : "per day";
  const suffix = limit === 0
    ? ", or once an administrator raises the allowance in Admin › Apps › AI models › Policies."
    : ".";
  const message = `You have reached the ${cadence} allowance for ${definition.name} (${limit} ${per}). It starts again on ${window.resetDay} (UTC)${suffix}`;
  return new WorkspaceError("rate_limited", message, {
    retryable: false,
    detail: {
      state: "allowance",
      allowance: definition.id,
      name: definition.name,
      period: definition.period,
      limit,
      used,
      periodStart: window.periodStart,
      resetsAt: window.resetsAt,
      resetDate: window.resetDate,
      providerContacted,
    },
  });
}

export function allowanceDenied(error: unknown): error is WorkspaceError {
  if (!(error instanceof WorkspaceError) || error.code !== "rate_limited") return false;
  const detail = error.toBody().detail;
  return typeof detail === "object" && detail.state === "allowance";
}

/** Reads the effective organization allowance limit and current UTC period bounds for one call. */
export async function allowanceLimitFor(configuration: ConfigurationService, workspace: string, id: ModelAllowance, at: number): Promise<ModelAllowanceLimit> {
  const definition = allowanceOf(id);
  const configured = await configuration.value<number>(definition.key, placesOf(workspace));
  const limit = configured ?? definition.default;
  const window = allowanceWindow(definition.period, at);
  return { id, limit, periodStart: window.periodStart, periodEnd: window.resetsAt };
}

export interface AllowanceStatus {
  id: ModelAllowance;
  setting: string;
  name: string;
  period: AllowancePeriod;
  limit: number;
  used: number;
  remaining: number;
  periodStart: number;
  resetsAt: number;
  resetDate: string;
}

const allowanceItemSchema: JsonSchema = {
  type: "object",
  required: ["id", "setting", "name", "period", "limit", "used", "remaining", "periodStart", "resetsAt", "resetDate"],
  additionalProperties: false,
  properties: {
    id: { type: "string", enum: [...modelAllowances], description: "The allowance identifier." },
    setting: { type: "string", description: "The organization setting key that configures this allowance." },
    name: { type: "string", description: "The allowance's display name." },
    period: { type: "string", enum: ["month", "day"], description: "Whether the allowance counts per UTC calendar month or per UTC calendar day." },
    limit: { type: "integer", minimum: 0, description: "How many requests the caller is allowed in the current period." },
    used: { type: "integer", minimum: 0, description: "How many requests the caller has used or holds in flight in the current period." },
    remaining: { type: "integer", minimum: 0, description: "How many requests remain for the caller in the current period." },
    periodStart: { type: "number", description: "Start of the current period in milliseconds since epoch (UTC)." },
    resetsAt: { type: "number", description: "When the allowance starts again, in milliseconds since epoch (UTC)." },
    resetDate: { type: "string", description: "The UTC calendar date (YYYY-MM-DD) when the allowance starts again." },
  },
};

export interface AllowanceCapabilityOptions {
  configuration: ConfigurationService;
  repository: ModelsRepository;
  now?(): number;
}

export function allowanceCapabilitiesOf(options: AllowanceCapabilityOptions): Capability[] {
  const { configuration, repository } = options;
  const now = options.now ?? Date.now;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });

  return [
    capability<{ allowance?: ModelAllowance }>({
      version: 1,
      module: "models",
      execution: "inline",
      channels: ["http", "mcp", "cli", "automation"],
      openWorld: false,
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      id: "models.allowances.get",
      acts: [{ act: "read", resource: "models.policy" }],
      description: "The caller's current AI feature allowances in their organization: each allowance's name, setting key, period (month or day, UTC), organization limit, how many the caller has used in the current period, how many remain and the date it starts again.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          allowance: { type: "string", enum: [...modelAllowances], description: "Optional allowance id to inspect. Left out, every allowance is returned." },
        },
      },
      output: {
        type: "object",
        required: ["allowances"],
        additionalProperties: false,
        properties: {
          allowances: { type: "array", items: allowanceItemSchema },
        },
      },
    }, async (input, context) => {
      const at = now();
      const selected = input.allowance ? [allowanceOf(input.allowance)] : allowanceDefinitions;
      const allowances: AllowanceStatus[] = await Promise.all(selected.map(async (definition) => {
        const { limit, periodStart, periodEnd } = await allowanceLimitFor(configuration, context.workspace, definition.id, at);
        const used = await repository.allowanceUsed(context.workspace, context.actor.id, definition.id, periodStart, periodEnd, at);
        const resetDate = new Date(periodEnd).toISOString().slice(0, 10);
        return {
          id: definition.id,
          setting: definition.key,
          name: definition.name,
          period: definition.period,
          limit,
          used,
          remaining: Math.max(0, limit - used),
          periodStart,
          resetsAt: periodEnd,
          resetDate,
        };
      }));
      return { allowances };
    }),
  ];
}
