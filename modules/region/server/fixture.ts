import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { REGION_POLICY, residencyActions, type ResidencyAction } from "@open-workspace/server-core/region";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { REGION_REPOSITORY } from "./repository.ts";
import { REGION_TRANSPORT, type RegionMove, type RegionTransport } from "./transport.ts";

/*
 * Two modules made for the tests alone (`testing: true`): the server has them only when it runs for them.
 *
 * `regionfixture` stands for the modules that handle protected data, models, search, recording, backup and outside
 * connections, none of which asks the residency check yet. It does what each of them will do: ask the check through
 * the port before it does its work, and do the work only when the check let it (GAT-30).
 *
 * `regiontarget` stands for a second region. A deployment under test runs one, so nothing real carries data
 * anywhere; this keeps, in memory, what a move copied to "the other side", in parts, and can be told to fail a
 * copy or a comparison so that the tests see a move wait, go on from where it stood, and be taken back (GAT-31).
 */

const definition = (id: string, more: Pick<CapabilityDefinition, "acts" | "kind" | "effect" | "idempotent" | "description" | "input" | "output">): CapabilityDefinition => ({
  id, version: 1, module: id.split(".")[0], execution: "inline", channels: ["http", "mcp", "cli", "automation"], openWorld: false,
  requires: { scopes: [more.kind === "query" ? "read" : "write"] }, ...more,
});

export const regionFixture: ServerModule = {
  manifest: { id: "regionfixture", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [REGION_POLICY, AUDIT_LOG] },
  start(_context, services) {
    const policy = services.get(REGION_POLICY);
    // A store of the platform's, to open a transaction with: the fixture keeps nothing of its own.
    const store = services.get(AUDIT_LOG);
    const handled = new Map<string, number>();
    // Where its own stand-in providers keep and compute data, as a module with real providers declares theirs.
    policy.declareProviders("regionfixture", async () => [
      { id: "regionfixture.model", name: "Test model provider", kind: "model", region: "us-east", stores: false, processes: true },
      { id: "regionfixture.archive", name: "Test archive", kind: "storage", region: "eu-central", stores: true, processes: false, private: true },
      { id: "regionfixture.relay", name: "Test relay", kind: "connection", stores: false, processes: true },
    ]);
    return {
      capabilities: [{
        definition: definition("regionfixture.data.handle", {
          acts: { act: "edit", resource: "region.assignment" },
          kind: "command", effect: "write", idempotent: false,
          description: "Stands for a service that stores, processes or sends an organization's data: asks the residency check first and does its work only when the check allows it. Answers how many times the work was done for the organization. A fixture of the tests.",
          input: {
            type: "object", additionalProperties: false, required: ["service", "action"],
            properties: {
              service: { type: "string", enum: ["models", "search", "recording", "backup", "connection"], description: "The service it stands for." },
              action: { type: "string", enum: [...residencyActions] }, region: { type: "string", maxLength: 63 }, destination: { type: "string", maxLength: 255 },
              transaction: { type: "boolean", description: "Ask inside a change of its own, as a module that checks while it writes does." },
            },
          },
          output: { type: "object", additionalProperties: false, required: ["handled"], properties: { handled: { type: "integer", description: "How many times the work was done." } } },
        }),
        async run(input, context) {
          const { service, action, region, destination, transaction } = input as { service: string; action: ResidencyAction; region?: string; destination?: string; transaction?: boolean };
          const ask = () => policy.check(context, action, { service, ...(region ? { region } : {}), ...(destination ? { destination } : {}), resources: [{ workspace: context.workspace, type: "regionfixture.item", id: `${service}-1` }] });
          await (transaction ? store.atomically(ask) : ask());
          handled.set(context.workspace, (handled.get(context.workspace) ?? 0) + 1);
          return { handled: handled.get(context.workspace)! };
        },
      }, {
        definition: definition("regionfixture.data.count", {
          acts: { act: "read", resource: "region.assignment" },
          kind: "query", effect: "none", idempotent: true,
          description: "Answers how many times the fixture's stand-in services did their work for the organization: what a refused call must leave unchanged. A fixture of the tests.",
          input: { type: "object", additionalProperties: false, properties: {} },
          output: { type: "object", additionalProperties: false, required: ["handled"], properties: { handled: { type: "integer", description: "How many times the work was done." } } },
        }),
        run: (_input, context) => ({ handled: handled.get(context.workspace) ?? 0 }),
      }],
    };
  },
};

/** How many parts the stand-in copies an organization in, and what each holds. */
const PARTS = 3;
const PER_PART = { database: 10, objects: 4 };

interface Held { workspace: string; target: string; parts: number; final: boolean; mark?: string; discarded: boolean; oldCopies: "none" | "kept" | "removed" }

export const regionTargetFixture: ServerModule = {
  manifest: { id: "regiontarget", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [REGION_REPOSITORY, CONFIGURATION], provides: [REGION_TRANSPORT] },
  start(_context, services) {
    const repository = services.get(REGION_REPOSITORY);
    const configuration = services.get(CONFIGURATION);
    const held = new Map<string, Held>();
    const calls: string[] = [];
    const faults = { copies: 0, verify: false, unreachable: false, delayMs: 0 };
    const of = (move: RegionMove) => {
      let entry = held.get(move.id);
      if (!entry) held.set(move.id, entry = { workspace: move.workspace, target: move.target, parts: 0, final: false, discarded: false, oldCopies: "none" });
      return entry;
    };
    const copied = (entry: Held) => ({ database: entry.parts * PER_PART.database + (entry.final ? 1 : 0), objects: entry.parts * PER_PART.objects });
    const transport: RegionTransport = {
      async inspect() {
        calls.push("inspect");
        if (faults.unreachable) return { findings: [{ check: "storage", state: "blocked", message: "The target region's database does not answer." }], inventory: [] };
        return {
          findings: [
            { check: "storage", state: "passed", message: "The target region's database and object store answer and have room." },
            { check: "indexes", state: "passed", message: "The search index is built again in the target region from what is copied." },
            { check: "backups", state: "passed", message: "Backups go on in the target region from the switch." },
          ],
          inventory: [{ kind: "database", items: PARTS * PER_PART.database }, { kind: "objects", items: PARTS * PER_PART.objects }],
        };
      },
      async copy(move, checkpoint, { final, signal }) {
        if (faults.delayMs) await new Promise((resolve) => setTimeout(resolve, faults.delayMs));
        signal.throwIfAborted();
        if (faults.copies > 0) {
          faults.copies -= 1;
          calls.push("copy:failed");
          throw new WorkspaceError("unavailable", "The target region did not answer.");
        }
        const entry = of(move);
        if (final) {
          // What was written between the first pass and the cut-over.
          entry.final = true;
          calls.push("copy:final");
          return { done: true, checkpoint: { part: PARTS, final: true }, copied: copied(entry) };
        }
        const part = ((checkpoint as { part?: number } | undefined)?.part ?? 0) + 1;
        entry.parts = Math.max(entry.parts, part);
        calls.push(`copy:${part}`);
        return { done: part >= PARTS, checkpoint: { part }, copied: copied(entry) };
      },
      async freeze(move) {
        const entry = of(move);
        entry.mark ??= `mark-${move.id.slice(0, 8)}`;
        calls.push("freeze");
        return { id: entry.mark };
      },
      async verify(move) {
        calls.push("verify");
        if (faults.verify) {
          faults.verify = false;
          return [{ check: "verify", state: "blocked", message: "The target holds 41 of 43 items." }];
        }
        const entry = of(move);
        return [{ check: "verify", state: "passed", message: `The target holds what the source held at ${entry.mark}, and answers for the organization.` }];
      },
      async discard(move) {
        const entry = held.get(move.id);
        if (entry && !entry.discarded) { entry.discarded = true; entry.parts = 0; entry.final = false; calls.push("discard"); }
      },
      async removeOldCopies(move) {
        of(move).oldCopies = "removed";
        calls.push("removeOldCopies");
      },
    };
    services.provide(REGION_TRANSPORT, transport);
    const heldSchema = {
      type: "object", required: ["workspace", "target", "copied", "discarded"],
      properties: { workspace: { type: "string" }, target: { type: "string" }, copied: { type: "object", additionalProperties: { type: "integer" } }, mark: { type: "string" }, discarded: { type: "boolean" }, oldCopies: { type: "string" } },
    };
    return {
      capabilities: [{
        definition: definition("regiontarget.transport.set", {
          acts: { act: "edit", resource: "region.migration" },
          kind: "command", effect: "write", idempotent: true,
          description: "Tells the stand-in second region how to misbehave next: fail a number of copies as out of reach, find a difference at the comparison, not answer when inspected, or take a while for each part. A fixture of the tests.",
          input: {
            type: "object", additionalProperties: false,
            properties: {
              failCopies: { type: "integer", minimum: 0, maximum: 20 }, failVerify: { type: "boolean" }, unreachable: { type: "boolean" },
              delayMs: { type: "integer", minimum: 0, maximum: 5000 },
            },
          },
          output: { type: "object", additionalProperties: false, required: ["set"], properties: { set: { type: "boolean" } } },
        }),
        run(input) {
          const { failCopies, failVerify, unreachable, delayMs } = input as { failCopies?: number; failVerify?: boolean; unreachable?: boolean; delayMs?: number };
          if (failCopies !== undefined) faults.copies = failCopies;
          if (failVerify !== undefined) faults.verify = failVerify;
          if (unreachable !== undefined) faults.unreachable = unreachable;
          if (delayMs !== undefined) faults.delayMs = delayMs;
          return { set: true };
        },
      }, {
        // A move back is asked of the region that holds the data, and a deployment under test has no second one to
        // ask. The stand-in answers as that region would once it had carried the move out: the organization is here again.
        definition: definition("regiontarget.organization.return", {
          acts: { act: "restore", resource: "region.assignment" },
          kind: "command", effect: "write", idempotent: true,
          description: "Brings the caller's organization back to the region this deployment runs in, as the second region would report once it had moved it back, so that a test which moved the organization away can leave it where it found it. A fixture of the tests.",
          input: { type: "object", additionalProperties: false, properties: {} },
          output: { type: "object", additionalProperties: false, required: ["region", "version"], properties: { region: { type: "string" }, version: { type: "integer" } } },
        }),
        async run(_input, context) {
          const home = await configuration.value<string>("region.id") ?? "local-primary";
          const current = await repository.assignment(context.workspace);
          if (!current || current.region === home) return { region: home, version: current?.version ?? 0 };
          const version = current.version + 1;
          await repository.putAssignment({ workspace: context.workspace, region: home, version, assignedAt: Date.now(), assignedBy: { id: context.actor.id, name: context.actor.name } });
          return { region: home, version };
        },
      }, {
        definition: definition("regiontarget.transport.get", {
          acts: { act: "read", resource: "region.migration" },
          kind: "query", effect: "none", idempotent: true,
          description: "Answers what the stand-in second region holds of the caller's organization after its moves, and every call the transport received in order, so that a test sees what was copied once and what was removed. A fixture of the tests.",
          input: { type: "object", additionalProperties: false, properties: {} },
          output: {
            type: "object", additionalProperties: false, required: ["moves", "calls"],
            properties: { moves: { type: "array", items: heldSchema }, calls: { type: "array", items: { type: "string" } } },
          },
        }),
        run: (_input, context) => ({
          moves: [...held.values()].filter((entry) => entry.workspace === context.workspace)
            .map((entry) => ({ workspace: entry.workspace, target: entry.target, copied: copied(entry), ...(entry.mark ? { mark: entry.mark } : {}), discarded: entry.discarded, oldCopies: entry.oldCopies })),
          calls: [...calls],
        }),
      }],
    };
  },
};
