import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { PROCESS_STANDARDS_FORMATS } from "@open-workspace/core/process-standards";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type {
  ProcessStandardsExportInput,
  ProcessStandardsImportInput,
  ProcessStandardsListImportsInput,
  ProcessStandardsService,
} from "./process-standards-service.ts";

/*
 * BP80 Admin Capabilities for Process Standards at the Edges (Y.8, Z.17 E.13):
 *   - `models.process.standards.export`
 *   - `models.process.standards.import`
 *   - `models.process.standards.listImports`
 *
 * All three work 100% with ZERO AI model configured (`P.3`) and use `administrationLeftOut`
 * (`channels: ["http", "cli"]`, `administrative: true`).
 */

const formatEnum = [...PROCESS_STANDARDS_FORMATS];
const anyObj: JsonSchema = { type: "object", additionalProperties: true };

const adminBase = {
  version: 1,
  module: "models",
  execution: "inline",
  channels: ["http", "cli"] as const,
  leftOut: administrationLeftOut,
  openWorld: false,
  administrative: true,
} as const;

export function processStandardsCapabilitiesOf(service: ProcessStandardsService): Capability[] {
  const wrap = <Input>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: () => ({ state: "ready" }),
    run: run as Capability["run"],
  });

  return [
    wrap<ProcessStandardsExportInput>(
      {
        ...adminBase,
        id: "models.process.standards.export",
        kind: "command",
        effect: "write",
        idempotent: true,
        audited: true,
        requires: { scopes: ["write"] },
        acts: [{ act: "export", resource: "models.process" }],
        description: "Exports workspace process events, rights-filtered decisions, evidence items (Z.17 E.13), and payload-free external record references in OCEL 2.0 (JSON or SQLite), XES (IEEE 1849), or stated-partial BPMN 2.0 XML. Works with zero AI model configured and applies S.1 de-identification by default.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["format"],
          properties: {
            format: { type: "string", enum: formatEnum, description: "Target process standard format." },
            processId: { type: "string", minLength: 1, maxLength: 200, description: "Optional process ID or slug filter." },
            flowId: { type: "string", minLength: 1, maxLength: 200, description: "Optional Open Workflow DSL 1.0 flow ID for stated-partial BPMN 2.0 export." },
            sinceMs: { type: "integer", minimum: 0, description: "Optional inclusive start timestamp (epoch ms)." },
            untilMs: { type: "integer", minimum: 0, description: "Optional inclusive end timestamp (epoch ms)." },
            includePersonalData: { type: "boolean", description: "Only honored for unrestricted administrators; defaults to false (S.1 de-identified)." },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: [
            "format",
            "contentType",
            "fileName",
            "encoding",
            "content",
            "byteLength",
            "eventCount",
            "objectCount",
            "caseCount",
            "decisionCount",
            "evidenceCount",
            "externalReferenceCount",
            "deidentified",
            "partial",
            "omittedFeatures",
            "warnings",
            "generatedAt",
          ],
          properties: {
            format: { type: "string", enum: formatEnum },
            contentType: { type: "string" },
            fileName: { type: "string" },
            encoding: { type: "string", enum: ["utf8", "base64"] },
            content: { type: "string" },
            byteLength: { type: "integer", minimum: 0 },
            eventCount: { type: "integer", minimum: 0 },
            objectCount: { type: "integer", minimum: 0 },
            caseCount: { type: "integer", minimum: 0 },
            decisionCount: { type: "integer", minimum: 0 },
            evidenceCount: { type: "integer", minimum: 0 },
            externalReferenceCount: { type: "integer", minimum: 0 },
            deidentified: { type: "boolean" },
            partial: { type: "boolean" },
            omittedFeatures: { type: "array", items: { type: "string" } },
            warnings: { type: "array", items: { type: "string" } },
            generatedAt: { type: "string" },
          },
        },
      },
      (input, context) => service.exportStandards(context, input),
    ),

    wrap<ProcessStandardsImportInput>(
      {
        ...adminBase,
        id: "models.process.standards.import",
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        requires: { scopes: ["write"] },
        acts: [{ act: "create", resource: "models.process" }],
        description: "Imports an OCEL 2.0 (JSON or base64 SQLite), XES (IEEE 1849), or BPMN 2.0 XML file into the M.2 process catalog and imported case store with ontology mapping and XXE/size-bound protection. Works with zero AI model configured.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["format", "payload", "sourceName"],
          properties: {
            format: { type: "string", enum: formatEnum, description: "Source file standard format." },
            payload: { type: "string", minLength: 1, description: "UTF-8 JSON/XML text, or base64-encoded SQLite binary for ocel2_sqlite." },
            sourceName: { type: "string", minLength: 1, maxLength: 260, description: "Original source file or system name." },
            processName: { type: "string", minLength: 1, maxLength: 200, description: "Optional display name for the catalogued process." },
            processSlug: { type: "string", minLength: 1, maxLength: 100, description: "Optional stable slug for the catalogued process." },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["importRecord", "process", "ontologyMappings", "warnings"],
          properties: {
            importRecord: anyObj,
            process: {
              type: "object",
              additionalProperties: false,
              required: ["id", "slug", "name", "sourceKind", "stepCount"],
              properties: {
                id: { type: "string" },
                slug: { type: "string" },
                name: { type: "string" },
                sourceKind: { type: "string", enum: ["discovered", "declared"] },
                stepCount: { type: "integer", minimum: 0 },
              },
            },
            ontologyMappings: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["sourceType", "ontologyType", "count"],
                properties: {
                  sourceType: { type: "string" },
                  ontologyType: { type: "string" },
                  count: { type: "integer", minimum: 0 },
                },
              },
            },
            warnings: { type: "array", items: { type: "string" } },
          },
        },
      },
      (input, context) => service.importStandards(context, input),
    ),

    wrap<ProcessStandardsListImportsInput>(
      {
        ...adminBase,
        id: "models.process.standards.listImports",
        kind: "query",
        effect: "none",
        idempotent: true,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "models.process" }],
        description: "Lists previous OCEL 2.0, XES, and BPMN 2.0 process imports recorded for the organization. Works with zero AI model configured.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            format: { type: "string", enum: formatEnum },
            processId: { type: "string", minLength: 1, maxLength: 200 },
            limit: { type: "integer", minimum: 1, maximum: 500 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["imports"],
          properties: {
            imports: { type: "array", items: anyObj },
          },
        },
      },
      (input, context) => service.listImports(context, input ?? {}),
    ),
  ];
}
