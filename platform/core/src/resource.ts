import type { JsonSchema } from "./capability.ts";

/*
 * A reference to something a capability works on: a file, a folder, later a message or an event. It says
 * which workspace it is in, what type of thing it is and its stable id. A thing that lives in another system,
 * such as a file in Nextcloud, also names the connection and its id there. Holding a reference grants nothing.
 */
export interface ResourceRef {
  workspace: string;
  /** `<module>.<type>`, such as `drive.file`. */
  type: string;
  id: string;
  source?: { connection: string; id: string };
}

/** A specific record identified by an outside read. Its location and display text come from the service. */
export interface ExternalRecordReference {
  label: string;
  recordId?: string;
  href?: string;
}

export const externalRecordSchema: JsonSchema = {
  type: "object", required: ["label"], additionalProperties: false,
  properties: {
    label: { type: "string", minLength: 1, maxLength: 300 },
    recordId: { type: "string", minLength: 1, maxLength: 2048 },
    href: { type: "string", maxLength: 2048, pattern: "^https://" },
  },
};

/** A resource a call works on, and what it does to it. */
export interface ResourceUse { resource: ResourceRef; action: string }

export const resourceRefSchema: JsonSchema = {
  type: "object", required: ["workspace", "type", "id"], additionalProperties: false,
  properties: {
    workspace: { type: "string", maxLength: 200 },
    type: { type: "string", pattern: "^[a-z][a-z0-9]*\\.[a-z][a-zA-Z0-9]*$", description: "<module>.<type>, such as drive.file." },
    id: { type: "string", minLength: 1, maxLength: 200 },
    source: { type: "object", required: ["connection", "id"], additionalProperties: false, properties: { connection: { type: "string" }, id: { type: "string" } } },
  },
};
