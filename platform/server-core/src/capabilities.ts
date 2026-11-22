import { randomUUID } from "node:crypto";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { CAPABILITY_ID, type Availability, type CapabilityDefinition, type CatalogEntry, type Channel } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode, type ErrorDetail } from "@open-workspace/core/errors";
import { CatalogError } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import { callbackSchema } from "@open-workspace/core/subscription";
import type { AuditRepository } from "./audit.ts";
import { fingerprintOf, type IdempotencyRepository } from "./idempotency.ts";
import { principalLocalization, token, turnedOffReason, type RequestPrincipal } from "./module.ts";
import { subjectOf, type LocalizationResolver } from "./localization.ts";

/*
 * The capability registry and the pipeline every call goes through, whichever way it came in (architecture.md,
 * section 7). A module contributes capabilities when it starts; the registry checks them and keeps the global
 * catalog. The protocol adapters (protocols/http, protocols/mcp) and, later, automation and the CLI turn a
 * request into an `ExecutionContext` and an input, and hand both to `execute`:
 *
 *   1. the context, from the verified session or token, built by the adapter;
 *   2. the channel: a capability is served only where it says it is;
 *   3. the caller's scopes;
 *   4. availability: missing, switched off, not set up or out of reach, each with its reason;
 *   5. the input, against the capability's schema;
 *   6. the resources the input points at, each with what the call does to it, handed to authorization (W5);
 *   7. for a command that names an idempotency key, the answer kept under it, when there is one;
 *   8. the implementation;
 *   9. in testing, the output against its schema, so that no schema says one thing while the code does another;
 *  10. the audit record of a command, or of any call refused (audit.ts).
 *
 * The events a command's change causes are published by the module, in the change's transaction (events/bus.ts).
 */

/** A capability as a module contributes it: its definition and its implementation. */
export interface Capability<Input = Record<string, unknown>, Output = unknown> {
  definition: CapabilityDefinition;
  /**
   * Whether it can run now for the caller, whose context says which organization asks: a use of a model that one
   * organization turned off is off there and nowhere else. Absent: whenever its module runs.
   */
  availability?(context: ExecutionContext): Availability | Promise<Availability>;
  /**
   * The resources an input points at and what the call does to each, such as `read` or `edit` (core/access.ts),
   * for authorization to decide before the implementation runs. A capability whose implementation asks on its
   * own, as Drive's do through the routes' code, leaves it out.
   */
  resources?(input: Input, context: ExecutionContext): ResourceUse[];
  run(input: Input, context: ExecutionContext): Output | Promise<Output>;
}

/** A resource a call works on, and what it does to it. */
export interface ResourceUse { resource: ResourceRef; action: string }

/** What `register` throws: capabilities that break the rules of the catalog, with every reason. */
export class CapabilityRuleError extends Error {}

/** An output that is a picture. Adapters send its bytes as they are, where other outputs go as JSON. */
export class Picture {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  constructor(bytes: Uint8Array, mimeType: string) {
    this.bytes = bytes;
    this.mimeType = mimeType;
  }
}

export interface CapabilityRegistry {
  /** Adds a module's capabilities. It throws, with the reasons, when one of them breaks a rule of the catalog. */
  register(capabilities: Capability[]): void;
  /** Every definition, in the order they were registered, for an adapter that sets up its routes at start. */
  definitions(): CapabilityDefinition[];
  /** The capabilities a caller may use, with whether each can run now. */
  catalog(context: ExecutionContext): Promise<CatalogEntry[]>;
  /** Runs one capability through the pipeline. A refusal is a `WorkspaceError`. */
  execute(id: string, input: unknown, context: ExecutionContext): Promise<unknown>;
}

/** The catalog and its pipeline, for a module that runs other modules' capabilities, as automation does. */
export const CAPABILITIES = token<CapabilityRegistry>("workspace.capabilities", "the catalog of capabilities and its pipeline");

export interface RegistryOptions {
  localize?: LocalizationResolver;
  /** Checks every output against its schema. On in the tests; a mismatch is then an error. */
  checkOutputs?: boolean;
  /**
   * Told of every call when it has ended: who for, through what, and how it ended. The audit log takes its
   * records from here (W7); until then the tests read them.
   */
  onExecuted?(record: ExecutionRecord): void;
  /** Decides whether the context may do what a call does to the resources it points at, and throws when not. */
  authorize?(context: ExecutionContext, definition: CapabilityDefinition, resources: ResourceUse[]): void | Promise<void>;
  /** Where commands, and calls refused, are recorded. */
  audit?: AuditRepository;
  /** Where the answers to calls with an idempotency key are kept. */
  idempotency?: IdempotencyRepository;
  /**
   * The modules the organization turned off (EXT-11). A module that is off has its capabilities in the catalog as
   * `not_enabled`, out of MCP's list, and refused. Asked once per catalog and once per call.
   */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
  /** Whether the organization opened administration to outside MCP clients (ADM-06). Off when absent. */
  administrationOverMcp?(workspace: string): Promise<boolean>;
  /**
   * Runs a capability declared `execution: "task"` as a task of the workspace's queues, once the call was checked,
   * and answers with the task to follow. The task runs it again with its own context, which carries `taskId`.
   * `callback` is the address the caller gave to be told when the task ends (AGF-005), taken out of the input.
   */
  defer?(id: string, input: unknown, context: ExecutionContext, options?: { callback?: string }): Promise<unknown>;
  now?(): number;
}

/** How long an idempotency key keeps its answer. */
export const IDEMPOTENCY_TTL = 24 * 60 * 60 * 1000;

/** One call, as the audit log will keep it. */
export interface ExecutionRecord {
  requestId: string;
  capability: string;
  workspace: string;
  actor: ExecutionContext["actor"];
  channel: ExecutionContext["channel"];
  /** `done`, or the code it was refused with. */
  outcome: "done" | ErrorCode;
}

/**
 * The context of one call from a principal, as an adapter builds it. A principal that works in no organization
 * has none: an adapter answers it as refused (`NO_ORGANIZATION` in module.ts).
 */
export function contextFor(principal: RequestPrincipal, channel: ExecutionContext["channel"], requestId: string = randomUUID()): ExecutionContext {
  const { user, kind, scopes, workspace, via } = principal;
  if (!workspace) throw new WorkspaceError("forbidden", "You are not a member of an organization in this workspace yet. Ask an administrator to invite you.");
  const localization = principal[principalLocalization];
  return { workspace: workspace.id, role: workspace.role, actor: { id: user.id, name: user.name, kind }, scopes, channel, requestId,
    ...(via ? { delegation: via } : {}), ...(localization ? { localization } : {}) };
}

/** Says in words what is wrong with an input, the way a person would put it. */
function described(errors: ErrorObject[] | null | undefined) {
  return (errors ?? []).map((error) => {
    const where = error.instancePath ? error.instancePath.slice(1).replaceAll("/", ".") : "the input";
    if (error.keyword === "required") return `${error.params.missingProperty} is needed.`;
    if (error.keyword === "enum") return `${where} must be one of ${(error.params.allowedValues as unknown[]).join(", ")}.`;
    if (error.keyword === "type") return `${where} must be ${[error.params.type].flat().join(" or ")}.`;
    return `${where} ${error.message}.`;
  }).join(" ");
}

/**
 * What is wrong with an input, for a program (AGF-019): the fields at fault by their path, and the values a field may
 * take where its schema lists them.
 */
function faults(errors: ErrorObject[] | null | undefined): ErrorDetail {
  const fields = new Set<string>();
  const allowed: Record<string, unknown[]> = {};
  for (const error of errors ?? []) {
    const path = error.instancePath ? error.instancePath.slice(1).replaceAll("/", ".") : "";
    const field = error.keyword === "required" ? [path, String(error.params.missingProperty)].filter(Boolean).join(".")
      : error.keyword === "additionalProperties" ? [path, String(error.params.additionalProperty)].filter(Boolean).join(".") : path;
    if (field) fields.add(field);
    if (error.keyword === "enum" && field) allowed[field] = error.params.allowedValues as unknown[];
  }
  return { fields: [...fields], ...(Object.keys(allowed).length ? { allowed } : {}) };
}

/** What to do about a capability that cannot run now, by why (CAP-06). */
const stateHints: Partial<Record<Availability["state"], string>> = {
  not_enabled: "Ask an administrator of the organization to turn the service on (`workspace.module.turn`).",
  not_configured: "Ask the deployment's administrator to set it up; until then use the capabilities the catalog lists as ready.",
  unavailable: "Wait a moment and send the same call again.",
};

const known = (state: Availability["state"]): ErrorCode => state === "ready" ? "internal" : state;

/**
 * A capability that runs as a task takes a `callback` address besides its own input (AGF-005): the registry adds it
 * to the input's schema, so that every channel describes it, and takes it out again before the capability sees it.
 */
function withCallback(definition: CapabilityDefinition): CapabilityDefinition {
  if (definition.execution !== "task") return definition;
  const properties = (definition.input.properties ?? {}) as Record<string, unknown>;
  return { ...definition, input: { ...definition.input, properties: { ...properties, callback: callbackSchema } } };
}

export function createRegistry(options: RegistryOptions = {}): CapabilityRegistry {
  // Union types (`["string", "null"]`) are how the inputs say "this or empty"; other unknown keywords are mistakes.
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
  // `definition` is the capability's as the catalog shows it: a task's input takes a callback as well.
  const entries = new Map<string, { capability: Capability; definition: CapabilityDefinition; input: ValidateFunction; output: ValidateFunction }>();

  function problems(definition: CapabilityDefinition) {
    const found: string[] = [];
    const { id, module } = definition;
    if (!CAPABILITY_ID.test(id)) found.push(`${id}: an id is <module>.<noun>.<verb> in lower case`);
    if (!id.startsWith(`${module}.`)) found.push(`${id}: the id must start with its module, ${module}`);
    if (entries.has(id)) found.push(`${id}: registered twice`);
    if (!Number.isInteger(definition.version) || definition.version < 1) found.push(`${id}: the version is a whole number from 1`);
    if (!definition.description.trim()) found.push(`${id}: it needs a description`);
    if (!definition.channels.length) found.push(`${id}: it names no channel`);
    if (definition.input.type !== "object") found.push(`${id}: the input is an object`);
    if (definition.kind === "query" && definition.effect !== "none") found.push(`${id}: a query changes nothing, so its effect is none`);
    if (definition.execution === "task" && (definition.input.properties as Record<string, unknown> | undefined)?.callback) {
      found.push(`${id}: callback is the address a task's caller is told at, which the registry adds; name the input otherwise`);
    }
    return found;
  }

  const now = options.now ?? Date.now;

  const nothingOff: ReadonlySet<string> = new Set();
  async function availabilityOf(capability: Capability, off: ReadonlySet<string>, context: ExecutionContext): Promise<Availability> {
    if (off.has(capability.definition.module)) return { state: "not_enabled", reason: turnedOffReason(capability.definition.module) };
    try {
      return (await capability.availability?.(context)) ?? { state: "ready" };
    } catch (error) {
      return { state: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  /** The ways in that serve a capability for the context: administration reaches MCP only where the organization opened it. */
  function channelsFor(definition: CapabilityDefinition, administrationOpened: boolean): readonly Channel[] {
    if (!definition.administrative || definition.channels.includes("mcp")) return definition.channels;
    return administrationOpened ? [...definition.channels, "mcp"] : definition.channels;
  }
  const opened = async (context: ExecutionContext) => await options.administrationOverMcp?.(context.workspace) ?? false;
  const offFor = async (context: ExecutionContext) => await options.modulesOff?.(context.workspace) ?? nothingOff;

  return {
    register(capabilities) {
      const found: string[] = [];
      const compiled: [Capability, CapabilityDefinition, ValidateFunction, ValidateFunction][] = [];
      const ids = new Set<string>();
      for (const capability of capabilities) {
        const { definition } = capability;
        const mine = problems(definition);
        if (ids.has(definition.id)) mine.push(`${definition.id}: registered twice`);
        ids.add(definition.id);
        const shown = withCallback(definition);
        try {
          compiled.push([capability, shown, ajv.compile(shown.input), ajv.compile(definition.output)]);
        } catch (error) {
          mine.push(`${definition.id}: its schema is not valid: ${error instanceof Error ? error.message : String(error)}`);
        }
        found.push(...mine);
      }
      if (found.length) throw new CapabilityRuleError(`Capabilities that break the rules of the catalog:\n  ${found.join("\n  ")}`);
      for (const [capability, definition, input, output] of compiled) entries.set(definition.id, { capability, definition, input, output });
    },

    definitions: () => [...entries.values()].map(({ definition }) => definition),

    async catalog(context) {
      const allowed = [...entries.values()].filter(({ definition }) => definition.requires.scopes.every((scope) => context.scopes.includes(scope)));
      const [off, administration] = await Promise.all([offFor(context), opened(context)]);
      return Promise.all(allowed.map(async ({ capability, definition }) => {
        const channels = channelsFor(definition, administration);
        const { leftOut } = definition;
        // A channel the caller is served on has no reason to be left out: administration opened to apps is on MCP.
        const reasons = leftOut && Object.fromEntries(Object.entries(leftOut).filter(([channel]) => !channels.includes(channel as Channel)));
        return { ...definition, channels, ...(reasons ? { leftOut: reasons } : {}), availability: await availabilityOf(capability, off, context) };
      }));
    },

    async execute(id, input, context) {
      const record = async (outcome: ExecutionRecord["outcome"]) => {
        options.onExecuted?.({ requestId: context.requestId, capability: id, workspace: context.workspace, actor: context.actor, channel: context.channel, outcome });
        // A query that answered is not recorded, unless it says so: the log says what was done, and what was refused.
        const definition = entries.get(id)?.definition;
        if (!options.audit || (outcome === "done" && definition?.kind !== "command" && !definition?.audited)) return;
        await options.audit.add({
          id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: id, outcome,
          requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.taskId ? { taskId: context.taskId } : {}),
          ...(context.delegation ? { delegation: context.delegation } : {}),
        // The call has happened either way; a record that could not be written does not undo it.
        }).catch(() => undefined);
      };
      try {
        const output = await run(id, input, context);
        await record("done");
        return output;
      } catch (error) {
        await record(error instanceof WorkspaceError ? error.code : "internal");
        throw error;
      }
    },
  };

  async function run(id: string, input: unknown, caller: ExecutionContext): Promise<unknown> {
    const entry = entries.get(id);
    if (!entry) throw new WorkspaceError("not_found", `There is no capability ${id}.`, { detail: { resource: { type: "workspace.capability", id } }, hint: "The catalog lists the capabilities there are, with their ids." });
    const { capability, definition, input: validInput, output: validOutput } = entry;
    const context = caller.localization || !options.localize ? caller : { ...caller, localization: await options.localize(subjectOf(caller)) };
    if (context.channel !== "page" && !channelsFor(definition, definition.administrative ? await opened(context) : false).includes(context.channel as Channel)) {
      const why = definition.leftOut?.[context.channel as Channel];
      throw new WorkspaceError("unsupported", `${id} is not offered over ${context.channel}.`, {
        detail: { state: "left_out", channels: [...definition.channels] }, ...(why ? { hint: why } : {}),
      });
    }
    const missing = definition.requires.scopes.filter((scope) => !context.scopes.includes(scope));
    if (missing.length) {
      throw new WorkspaceError("forbidden", `${id} needs permission to ${missing.join(" and ")}.`, {
        detail: { scopes: missing },
        hint: `Sign in again asking for the scope${missing.length > 1 ? "s" : ""} ${missing.join(" and ")}; the access given now does not include ${missing.length > 1 ? "them" : "it"}.`,
      });
    }
    const availability = await availabilityOf(capability, await offFor(context), context);
    if (availability.state !== "ready") {
      const hint = stateHints[availability.state];
      throw new WorkspaceError(known(availability.state), availability.reason ?? `${id} cannot run now.`, {
        detail: { state: availability.state, resource: { type: "workspace.capability", id } }, ...(hint ? { hint } : {}),
      });
    }
    let given = input ?? {};
    if (!validInput(given)) {
      throw new WorkspaceError("invalid_input", described(validInput.errors), {
        detail: faults(validInput.errors), hint: `Send it again with the fields fixed; the input's schema is in the catalog entry of \`${id}\`.`,
      });
    }
    // The address to tell when a task ends is the pipeline's, not the capability's.
    let callback: string | undefined;
    if (definition.execution === "task" && typeof (given as { callback?: unknown }).callback === "string") {
      ({ callback, ...given } = given as { callback: string });
      if (context.taskId || !options.defer) throw new WorkspaceError("unsupported", "A callback is given when the task is asked for, and this server runs no tasks.");
    }
    await options.authorize?.(context, definition, capability.resources?.(given as Record<string, unknown>, context) ?? []);
    // Long work answers with its task; the task's own call, which carries its id, does the work.
    if (definition.execution === "task" && !context.taskId && options.defer) return options.defer(id, given, context, callback ? { callback } : {});
    const keyed = options.idempotency && context.idempotencyKey && definition.kind === "command" ? options.idempotency : undefined;
    if (keyed) {
      const at = now();
      const fingerprint = fingerprintOf(id, given);
      const kept = await keyed.claim({ workspace: context.workspace, actor: context.actor.id, key: context.idempotencyKey!, capability: id, fingerprint, createdAt: at, expiresAt: at + IDEMPOTENCY_TTL });
      if (kept && (kept.capability !== id || kept.fingerprint !== fingerprint)) {
        throw new WorkspaceError("conflict", "That idempotency key was used for another call. Use a new key for a new call.", {
          detail: { state: "key_used", capability: kept.capability }, hint: "Send it with a new idempotency key: one key stands for one call and its input.",
        });
      }
      if (kept?.state === "pending") {
        throw new WorkspaceError("conflict", "A call with that idempotency key is still running. Ask again when it has ended.", {
          detail: { state: "pending" }, hint: "Send the same call with the same key again in a moment: it answers with the first call's result once that has ended.",
          retryable: true, retryAfter: 1,
        });
      }
      if (kept) return kept.output;
    }
    let output: unknown;
    try {
      output = await capability.run(given as Record<string, unknown>, context);
    } catch (error) {
      await keyed?.release(context.workspace, context.actor.id, context.idempotencyKey!);
      if (error instanceof WorkspaceError) throw error;
      // The catalog's rules refuse what would break it: a folder into itself, a save over someone else's.
      if (error instanceof CatalogError) throw new WorkspaceError("conflict", error.message);
      throw new WorkspaceError("internal", error instanceof Error ? error.message : String(error), {
        detail: { requestId: context.requestId },
        hint: keyed ? "Whether it took effect is unknown: send it again with the same idempotency key, which answers with the first result if there was one."
          : definition.kind === "command" ? "Whether it took effect is unknown: read back what it was to change before sending it again." : `If it happens again, report it with the request id ${context.requestId}.`,
      });
    }
    // A picture is drawn again when asked; its bytes are not kept.
    if (keyed && !(output instanceof Picture)) await keyed.complete(context.workspace, context.actor.id, context.idempotencyKey!, output === undefined ? null : JSON.parse(JSON.stringify(output)));
    // What a caller receives is the output as JSON, so that is what is checked: a field left undefined is absent.
    if (options.checkOutputs && !(output instanceof Picture) && !validOutput(output === undefined ? output : JSON.parse(JSON.stringify(output)))) {
      throw new WorkspaceError("internal", `${id} answered with something its output schema does not allow: ${described(validOutput.errors)}`);
    }
    return output;
  }
}
