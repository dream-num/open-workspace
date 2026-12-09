import type { EventDefinition } from "./event.ts";

/*
 * Shared pure-TypeScript contracts for BP80 — Process Standards at the Edges & Secretary Process Context
 * (Part Y.8, Y.10, Z.17 E.13; XSY-BP-008, XSY-BP-010, XSY-BP-AT-06).
 *
 * Keeps one internal data model and meets OCEL 2.0 (JSON & SQLite), XES (IEEE 1849),
 * BPMN 2.0 (import & stated-partial export), and CloudEvents 1.0 at the workspace's edges.
 */

export const PROCESS_STANDARDS_FORMATS = ["ocel2_json", "ocel2_sqlite", "xes", "bpmn2"] as const;
export type ProcessStandardsFormat = (typeof PROCESS_STANDARDS_FORMATS)[number];

export const IMPORTED_CASE_OUTCOMES = ["completed_in_business_terms", "failed", "unknown"] as const;
export type ImportedCaseOutcomeStatus = (typeof IMPORTED_CASE_OUTCOMES)[number];

export interface ProcessStandardsImportRecord {
  id: string;
  workspaceId: string;
  format: ProcessStandardsFormat;
  sourceName: string;
  processId: string;
  eventCount: number;
  objectCount: number;
  caseCount: number;
  warnings: string[];
  importedBy: string;
  importedAt: number;
}

export interface ProcessImportedCaseEvent {
  id: string;
  activity: string;
  time: string;
  actor?: string;
  resource?: string;
  lifecycle?: string;
  attributes?: Record<string, unknown>;
}

export interface ProcessImportedCaseObject {
  id: string;
  type: string;
  ontologyType?: string;
  attributes?: Record<string, unknown>;
}

export interface ProcessImportedCaseRecord {
  id: string;
  workspaceId: string;
  importId: string;
  processId: string;
  caseKey: string;
  events: ProcessImportedCaseEvent[];
  objects: ProcessImportedCaseObject[];
  outcomeStatus: ImportedCaseOutcomeStatus;
  startedAt?: number;
  endedAt?: number;
  actors: string[];
  departmentId?: string;
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// OCEL 2.0 Spec Data Model (JSON & SQLite)
// ---------------------------------------------------------------------------

export type Ocel2AttributeType = "string" | "time" | "integer" | "float" | "boolean";

export interface Ocel2AttributeDefinition {
  name: string;
  type: Ocel2AttributeType;
}

export interface Ocel2ObjectType {
  name: string;
  attributes: Ocel2AttributeDefinition[];
}

export interface Ocel2EventType {
  name: string;
  attributes: Ocel2AttributeDefinition[];
}

export interface Ocel2ObjectAttributeValue {
  name: string;
  time: string;
  value: string;
}

export interface Ocel2EventAttributeValue {
  name: string;
  value: string;
}

export interface Ocel2Relationship {
  objectId: string;
  qualifier: string;
}

export interface Ocel2Object {
  id: string;
  type: string;
  attributes?: Ocel2ObjectAttributeValue[];
  relationships?: Ocel2Relationship[];
}

export interface Ocel2Event {
  id: string;
  type: string;
  time: string;
  attributes?: Ocel2EventAttributeValue[];
  relationships?: Ocel2Relationship[];
}

export interface Ocel2Log {
  objectTypes: Ocel2ObjectType[];
  eventTypes: Ocel2EventType[];
  objects: Ocel2Object[];
  events: Ocel2Event[];
}

// ---------------------------------------------------------------------------
// BPMN 2.0 Parsed & Stated-Partial Export Contracts
// ---------------------------------------------------------------------------

export type Bpmn2NodeKind =
  | "startEvent"
  | "userTask"
  | "serviceTask"
  | "task"
  | "exclusiveGateway"
  | "parallelGateway"
  | "inclusiveGateway"
  | "endEvent";

export interface Bpmn2Node {
  id: string;
  kind: Bpmn2NodeKind;
  name: string;
  role?: string;
}

export interface Bpmn2SequenceFlow {
  id: string;
  sourceRef: string;
  targetRef: string;
  name?: string;
}

export interface Bpmn2ProcessModel {
  id: string;
  name: string;
  nodes: Bpmn2Node[];
  sequenceFlows: Bpmn2SequenceFlow[];
  warnings: string[];
}

export interface Bpmn2ExportResult {
  xml: string;
  partial: true;
  omittedFeatures: string[];
  nodeCount: number;
  flowCount: number;
}

// ---------------------------------------------------------------------------
// CloudEvents 1.0 Native Intake Contract (Y.8)
// ---------------------------------------------------------------------------

export type CloudEventsDeliveryMode = "structured" | "binary";

export interface CloudEventsEnvelopeMetadata {
  mode: CloudEventsDeliveryMode;
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time?: string;
  subject?: string;
  datacontenttype?: string;
  dataschema?: string;
  traceparent?: string;
  tracestate?: string;
  correlationId?: string;
  extensions?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Process Standards Export / Import Result Contracts
// ---------------------------------------------------------------------------

export interface ProcessStandardsExportResult {
  format: ProcessStandardsFormat;
  contentType: string;
  fileName: string;
  encoding: "utf8" | "base64";
  content: string;
  byteLength: number;
  eventCount: number;
  objectCount: number;
  caseCount: number;
  decisionCount: number;
  evidenceCount: number;
  externalReferenceCount: number;
  deidentified: boolean;
  partial: boolean;
  omittedFeatures: string[];
  warnings: string[];
  generatedAt: string;
}

export interface ProcessStandardsImportResult {
  importRecord: ProcessStandardsImportRecord;
  process: {
    id: string;
    slug: string;
    name: string;
    sourceKind: "discovered" | "declared";
    stepCount: number;
  };
  ontologyMappings: Array<{ sourceType: string; ontologyType: string; count: number }>;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Y.10 Secretary Process Context & Confirmed-Success Examples
// ---------------------------------------------------------------------------

export interface ProcessContextRequest {
  processId?: string;
  processSlug?: string;
  query?: string;
  currentStep?: string;
  departmentId?: string;
  limit?: number;
}

export interface ProcessContextStepSummary {
  id: string;
  name: string;
  app: string;
  role?: string;
  transitionsTo: string[];
}

export interface ProcessContextExampleCase {
  caseId: string;
  caseKey: string;
  source: "imported" | "workspace_decision";
  outcomeStatus: "completed_in_business_terms";
  summary: string;
  steps: string[];
  roles: string[];
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  decisionId?: string;
  similarityScore: number;
}

export interface ProcessContextResult {
  matched: boolean;
  process?: {
    id: string;
    slug: string;
    name: string;
    sourceKind: "discovered" | "declared";
  };
  usualPath: ProcessContextStepSummary[];
  currentStep?: ProcessContextStepSummary;
  typicalNextSteps: ProcessContextStepSummary[];
  typicalRoles: string[];
  similarSuccessfulCases: ProcessContextExampleCase[];
  excludedNonConfirmedCount: number;
  excludedUnauthorizedCount: number;
  guidance: string;
  modelRequired: false;
}

// ---------------------------------------------------------------------------
// Declared Events (BP80)
// ---------------------------------------------------------------------------

export const processStandardsEvents: EventDefinition[] = [
  {
    type: "models.process.standards.exported",
    version: 1,
    resource: "models.process",
    description: "Workspace process events, decisions, evidence items, and external record references were exported in OCEL 2.0 (JSON or SQLite), XES (IEEE 1849), or stated-partial BPMN 2.0 format (Y.8, Z.17 E.13).",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["format", "eventCount", "objectCount", "caseCount"],
      properties: {
        format: { type: "string", enum: [...PROCESS_STANDARDS_FORMATS] },
        processId: { type: "string" },
        flowId: { type: "string" },
        eventCount: { type: "integer", minimum: 0 },
        objectCount: { type: "integer", minimum: 0 },
        caseCount: { type: "integer", minimum: 0 },
        partial: { type: "boolean" },
      },
    },
  },
  {
    type: "models.process.standards.imported",
    version: 1,
    resource: "models.process",
    description: "An external OCEL 2.0 (JSON or SQLite), XES (IEEE 1849), or BPMN 2.0 file was imported into the M.2 process catalog and case store (Y.8).",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["importId", "format", "processId", "sourceName", "eventCount", "objectCount", "caseCount"],
      properties: {
        importId: { type: "string" },
        format: { type: "string", enum: [...PROCESS_STANDARDS_FORMATS] },
        processId: { type: "string" },
        sourceName: { type: "string" },
        eventCount: { type: "integer", minimum: 0 },
        objectCount: { type: "integer", minimum: 0 },
        caseCount: { type: "integer", minimum: 0 },
        warningCount: { type: "integer", minimum: 0 },
      },
    },
  },
];
