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

/**
 * A specific record identified by an outside read (Y.4).
 * Its location, system, and last observed status come from the service; the workspace keeps no copy of ERP/CRM state.
 */
export interface ExternalRecordReference {
  label: string;
  recordId?: string;
  href?: string;
  /** Outside connection id in `automation.connection` that owns this business record (Y.4). */
  connectionId?: string;
  /** Human-readable name of the outside system, e.g. "Salesforce", "SAP", or "Acme CRM" (Y.4). */
  systemName?: string;
  /** Last status reported by the outside system, displayed as "status as of <time>, from <system>" (Y.4 / XSY-BP-004). */
  lastSeenStatus?: string;
  /** ISO-8601 timestamp when `lastSeenStatus` was last seen from the outside system (Y.4 / XSY-BP-004). */
  lastSeenAt?: string;
}

/** Keep outside record locations safe for display, including links stored in conversation history. */
export function externalRecordLocator(value: unknown, webOnly = false): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && !webOnly) return String(value);
  if (typeof value !== "string") return;
  const raw = value.trim();
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f]/.test(raw)) return;
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  if (!scheme && webOnly) return;
  try {
    const url = new URL(raw, "https://record.invalid/");
    if (url.username || url.password || ["http:", "javascript:", "data:", "file:", "blob:", "vbscript:"].includes(url.protocol)) return;
    if (webOnly && url.protocol !== "https:") return;
    const sensitive = /^(access_token|id_token|refresh_token|token|api[-_]?key|sig(nature)?|x-amz-(credential|signature)|x-goog-(credential|signature))$/i;
    const fragment = url.hash.slice(1);
    const fragmentQuery = fragment.includes("?") ? fragment.slice(fragment.indexOf("?") + 1) : fragment;
    if ([...url.searchParams.keys(), ...new URLSearchParams(fragmentQuery).keys()].some(key => sensitive.test(key))) return;
    if (!scheme) return raw;
    return url.href.length <= 2048 ? url.href : undefined;
  } catch { return; }
}

export const externalRecordSchema: JsonSchema = {
  type: "object", required: ["label"], additionalProperties: false,
  properties: {
    label: { type: "string", minLength: 1, maxLength: 300 },
    recordId: { type: "string", minLength: 1, maxLength: 2048 },
    href: { type: "string", maxLength: 2048, pattern: "^https://" },
    connectionId: { type: "string", minLength: 1, maxLength: 200 },
    systemName: { type: "string", minLength: 1, maxLength: 200 },
    lastSeenStatus: { type: "string", minLength: 1, maxLength: 300 },
    lastSeenAt: { type: "string", minLength: 4, maxLength: 64 },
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
