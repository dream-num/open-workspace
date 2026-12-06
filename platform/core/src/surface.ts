import type { JsonSchema } from "./capability.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";

/*
 * What a person has in front of them in an app, said in a form an assistant can be given: the context protocol of
 * the Copilot supplement (COP-02, COP-03; docs/design/copilot.md, section 3). An app describes its surface through
 * a context provider of the client core; Copilot, and later Sites or any other reader, take it as it is said here.
 * It is a versioned contract with a runtime schema, not a prompt: it names resources by reference and points at
 * content instead of carrying it ("environment first, content on demand", COP-04).
 *
 * Everything in it is the page's claim. The server checks each resource against the caller's own access, and takes
 * who is asking from the session, never from here.
 */

/** The version of the envelope. A reader refuses one it does not know rather than guess at it. */
export const CONTEXT_PROTOCOL = 1;

/** The most resources and corresponding content references that one surface may describe. */
export const CONTEXT_MAX_RESOURCES = 20;

/**
 * The provider of an app that has none of its own: the frame says which app and page are open and nothing of what is
 * in them, so a reader can say plainly that it does not see the app's content (COP-03, SAT-04).
 */
export const GENERAL_CONTEXT = "workspace.general";

/**
 * Content a reader may ask for when it needs it, through a capability, with the reader's own permission: the cells a
 * person selected, the page of a site. The reference grants nothing; the capability is called as whoever reads.
 */
export interface ContentRef {
  resource: ResourceRef;
  /** The capability that reads it, such as `office.sheet.read`. */
  capability: string;
  /** Its input. */
  input: Record<string, unknown>;
  /** What it is, in a few words: "the selected cells". */
  description: string;
}

/** Provider id used when an Admin console page publishes structured operational context (Part O.5). */
export const ADMIN_CONTEXT_PROVIDER = "admin.console";

/** Structured operational context published by Admin console pages (Part O.5). */
export interface AdminSurfaceContext {
  app: "admin";
  page: string;
  selectedUserId?: string;
  selectedGroupId?: string;
  selectedDepartmentId?: string;
  selectedRoleId?: string;
  selectedSettingKey?: string;
  settingSource?: string;
  settingLocked?: boolean;
  openIncidentId?: string;
  openAlertId?: string;
  selectedRows?: string[];
}

export const ADMIN_SETTING_KEY_PATTERN = "^[a-z][a-zA-Z0-9_.-]{0,199}$";
const ADMIN_SINGLE_LINE_PATTERN = "^[^\\r\\n\\u0000-\\u001f]{1,200}$";

export const adminSurfaceContextSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["app", "page"],
  description: "Structured Admin console context describing the active page, selected principal/setting/incident/alert, and selected rows (Part O.5).",
  properties: {
    app: { const: "admin" },
    page: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    selectedUserId: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    selectedGroupId: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    selectedDepartmentId: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    selectedRoleId: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    selectedSettingKey: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SETTING_KEY_PATTERN },
    settingSource: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    settingLocked: { type: "boolean" },
    openIncidentId: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    openAlertId: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN },
    selectedRows: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 200, pattern: ADMIN_SINGLE_LINE_PATTERN } },
  },
};

export interface ContextEnvelope {
  schemaVersion: typeof CONTEXT_PROTOCOL;
  /** Unique for each capture. */
  contextId: string;
  /** The organization the page works in. A claim: the server compares it with the session's. */
  workspaceId: string;
  /** The module whose app is open: `office`, `sites`, `drive`. */
  moduleId: string;
  /** The open surface, unique within the page: `sheet:<file id>`, `#/admin`. */
  surfaceId: string;
  /** What is open, by reference. The first one is the surface's main resource. */
  resources: ResourceRef[];
  /** The selection: cells, a component, a paragraph. Its shape is the provider's. */
  selection?: unknown;
  /** What the surface shows besides the selection: the sheet, the filters, the page. Its shape is the provider's. */
  viewState?: unknown;
  /** Structured operational context when the open surface is in the Admin console (Part O.5). */
  adminContext?: AdminSurfaceContext;
  /** The version of the main resource as the page had it. */
  revision?: string;
  /** When it was captured, in milliseconds since 1970. */
  capturedAt: number;
  contentRefs?: ContentRef[];
  /** Which provider described it: `office.sheet`, or `GENERAL_CONTEXT` for an app without one. */
  providerId: string;
  /** Fields of an app's own, each under a key that starts with its module's id. */
  extensions?: Record<string, unknown>;
}

/** The envelope's schema: what every reader checks before it reads a field (COP-02). */
export const contextEnvelopeSchema: JsonSchema & { type: "object" } = {
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "contextId", "workspaceId", "moduleId", "surfaceId", "resources", "capturedAt", "providerId"],
  description: "What the person has open in an app, as the app's context provider describes it (context protocol 1). Everything in it is checked again on the server.",
  properties: {
    schemaVersion: { const: CONTEXT_PROTOCOL },
    contextId: { type: "string", minLength: 1, maxLength: 100 },
    workspaceId: { type: "string", minLength: 1, maxLength: 200 },
    moduleId: { type: "string", pattern: "^[a-z][a-z0-9]*$" },
    surfaceId: { type: "string", minLength: 1, maxLength: 300 },
    resources: { type: "array", maxItems: CONTEXT_MAX_RESOURCES, items: resourceRefSchema },
    selection: { description: "The selection, in the provider's own shape." },
    viewState: { description: "What the surface shows, in the provider's own shape." },
    adminContext: adminSurfaceContextSchema,
    revision: { type: "string", maxLength: 100 },
    capturedAt: { type: "number", minimum: 0 },
    contentRefs: {
      type: "array", maxItems: CONTEXT_MAX_RESOURCES,
      items: {
        type: "object", required: ["resource", "capability", "input", "description"], additionalProperties: false,
        properties: {
          resource: resourceRefSchema,
          capability: { type: "string", pattern: "^[a-z][a-z0-9]*(\\.[a-z][a-z0-9]*){2,}$" },
          input: { type: "object" },
          description: { type: "string", maxLength: 200 },
        },
      },
    },
    providerId: { type: "string", pattern: "^[a-z][a-z0-9]*(\\.[a-z][a-zA-Z0-9]*)+$" },
    extensions: { type: "object" },
  },
};

/** The type of resource a file of the catalog is (decision 0011), as an envelope names the file that is open. */
export const FILE_RESOURCE = "drive.file";

/** The most an envelope may weigh as JSON: a selection is described, not copied (COP-04). */
export const CONTEXT_MAX_BYTES = 32 * 1024;
