import type { Scope } from "./api.ts";
import type { ErrorCode } from "./errors.ts";

/*
 * A capability is something a module offers to the outside: a query or a command, described once and served
 * through every channel it names. The HTTP API, MCP, the CLI and automation are adapters over the same
 * definition and the same implementation (architecture.md, section 7). Internal classes, methods and editor
 * commands are never published by themselves: a module contributes its capabilities explicitly.
 */

/** A JSON Schema. It is what Fastify validates with, what OpenAPI is made of and what MCP tools carry. */
export type JsonSchema = { [keyword: string]: unknown };

/** The ways in that can serve a capability. */
export type Channel = "http" | "mcp" | "cli" | "automation";

export interface CapabilityDefinition {
  /** `<module>.<noun>.<verb>` in lower case, such as `drive.file.list`. Stable: a new meaning gets a new id or version. */
  id: string;
  /** Raised when the input or the output changes in a way an existing caller would notice. */
  version: number;
  /** The module that offers it, which is also the first part of its id. */
  module: string;
  /** A query changes nothing; a command may. */
  kind: "query" | "command";
  /** Written for a model and for a person: what it does, what it answers with, and what it needs. */
  description: string;
  input: JsonSchema & { type: "object" };
  output: JsonSchema;
  channels: readonly Channel[];
  /** What the caller must be allowed. Actions on resources come with authorization (W5). */
  requires: { scopes: readonly Scope[] };
  /**
   * What running it does outside the answer, so that a client can ask before it runs a destructive one. `none` is the
   * effect of a read: MCP clients see it as read-only.
   */
  effect: "none" | "write" | "external" | "destructive";
  /** `task` answers with a task to follow instead of the result. */
  execution: "inline" | "task";
  /** Whether running it twice with the same input does what running it once does. */
  idempotent: boolean;
  /** The capability supports a preview that shows what it would do without applying its effects. */
  preview?: true;
  /**
   * Why it is not served on each channel it leaves out, written for a person reading the catalog and for a model that
   * looks for another way: administration that reaches MCP only where an organization opens it, a change kept from
   * agents. Every channel missing from `channels` has its reason here (AGF-001); `pnpm check` refuses one without.
   */
  leftOut?: Partial<Record<Channel, string>>;
  /**
   * Whether it reaches beyond the workspace: the Internet, another system, a mailbox kept elsewhere. MCP clients see it
   * as `openWorldHint`. Optional only so that definitions written before it still compile: `pnpm check` asks every
   * capability to say, so nothing is taken for granted.
   */
  openWorld?: boolean;
  /**
   * Administration: organizations' and the deployment's settings, members, roles and apps. Not offered to outside MCP
   * clients unless an organization opens it to them, and then still checked call by call (ADM-06, AT-50).
   */
  administrative?: boolean;
  /**
   * Recorded in the audit log even when it only reads, as an administrator's looking up a file is: a file's name and
   * who has it can say a lot (W13). Queries are otherwise not recorded.
   */
  audited?: boolean;
  /**
   * Calls worth showing a program or a model: an input, and the output it answers with when that helps (AGF-002). The
   * description of the HTTP API carries them; a capability without one is described by an input made from its schema.
   */
  examples?: readonly CapabilityExample[];
  /**
   * The refusals of its own besides those every call can meet (the input, the sign-in, the scopes, the service, a
   * limit, the server's own error), such as `not_found` for a resource it names or `conflict` for a rule of its
   * catalog. The description of the HTTP API lists them with their statuses; absent, they are worked out from the
   * definition.
   */
  errors?: readonly ErrorCode[];
  /**
   * The MCP toolsets it is listed in besides its module's own, such as `core` for finding, reading and writing what
   * people work on (AGF-017). A toolset chooses what is listed, never what is allowed.
   */
  toolsets?: readonly string[];
}

/** One call of a capability, to show how it is used. */
export interface CapabilityExample {
  /** What the call does, in a few words: "A folder at the top of My Drive". */
  summary: string;
  input: Record<string, unknown>;
  output?: unknown;
}

/**
 * Whether a capability can run now, and if not, why. Each state is its own answer (CAP-06): a capability that
 * is missing, switched off, not set up or out of reach for a moment is never reported as ready.
 */
export type AvailabilityState = "ready" | "not_enabled" | "not_configured" | "unavailable" | "unsupported";
export interface Availability {
  state: AvailabilityState;
  /** For a person who can do something about it: what is missing and how to put it right. */
  reason?: string;
}

/** A capability as the catalog shows it to one caller. */
export interface CatalogEntry extends CapabilityDefinition {
  availability: Availability;
}

/**
 * Why administration leaves out MCP and flows, for the capabilities marked `administrative` to give as their
 * `leftOut` (decision 0024). Once an organization opens administration to apps, the catalog lists it on MCP instead.
 */
export const administrationLeftOut = {
  mcp: "Administration reaches MCP clients only where the organization's administrators opened it to apps (decision 0024); there it is listed as a tool.",
  automation: "Administration is not a step of flows: it is served over HTTP to Admin, and over MCP where an organization opens it (decision 0024).",
} as const satisfies Partial<Record<Channel, string>>;

/** The form of a capability's id. */
export const CAPABILITY_ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*){2,}$/;

/** The name of a capability as an MCP tool. Some clients take only letters, digits, `_` and `-` in a tool's name. */
export const toolName = (id: string) => id.replaceAll(".", "_");
