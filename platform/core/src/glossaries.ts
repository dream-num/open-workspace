import { administrationLeftOut, type CapabilityDefinition } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

export interface GlossaryTerm { source: string; target: string }
export interface Glossary {
  id: string;
  from: string;
  to: string;
  terms: GlossaryTerm[];
  version: number;
}
/** Summary of an organization glossary offered to members choosing a glossary for translation. */
export interface GlossarySummary {
  id: string;
  from: string;
  to: string;
  termCount: number;
  version: number;
}
export interface GlossaryUpdate extends Omit<Glossary, "version"> { expectedVersion: number }

const id = { type: "string", minLength: 1, maxLength: 128 };
const language = { type: "string", minLength: 2, maxLength: 255 };
const term = { type: "string", minLength: 1, maxLength: 1024 };
const version = { type: "integer", minimum: 1 };
const fields = {
  id, from: language, to: language, terms: { type: "array", maxItems: 10000, items: {
    type: "object", additionalProperties: false, required: ["source", "target"], properties: { source: term, target: term },
  } },
};
const result = { type: "object", additionalProperties: false, required: ["id", "from", "to", "terms", "version"], properties: { ...fields, version } };
const admin = {
  module: "localization", version: 1, execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut,
  administrative: true, openWorld: false,
} as const;

export const glossaryCapabilities = {
  get: {
    ...admin, id: "localization.glossary.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "localization.glossary" }],
    description: "Reads a translation glossary in the calling administrator’s organization, including its language pair, terms and current version.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id } }, output: result,
  },
  save: {
    ...admin, id: "localization.glossary.save", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "localization.glossary" }],
    description: "Creates or replaces a translation glossary in the calling administrator’s organization. Use version zero for a new glossary, or the last read version for an update.",
    input: { type: "object", additionalProperties: false, required: ["id", "from", "to", "terms", "expectedVersion"],
      properties: { ...fields, expectedVersion: { type: "integer", minimum: 0 } } }, output: result,
  },
} satisfies Record<string, CapabilityDefinition>;

export const glossaryChanged = {
  type: "localization.glossary.changed", version: 1,
  description: "The organization's bilingual glossary was saved. The event identifies the glossary and its revision.",
  data: { type: "object", additionalProperties: false, required: ["id", "version"], properties: { id, version } },
} satisfies EventDefinition;
