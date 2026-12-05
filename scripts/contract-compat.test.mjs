import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildContractSnapshot,
  buildPreReleaseContractBaseline,
  diffContracts,
  evaluateContractBaseline,
  extractHttpRoutes,
} from "./contract-compat.mjs";

const sampleCapability = (overrides = {}) => ({
  id: "drive.file.rename",
  version: 1,
  module: "drive",
  kind: "command",
  effect: "write",
  execution: "inline",
  idempotent: true,
  openWorld: false,
  channels: ["http", "mcp", "cli", "automation"],
  description: "Renames a Drive file and returns the updated metadata.",
  input: {
    type: "object",
    required: ["id", "name"],
    properties: {
      id: { type: "string", minLength: 1 },
      name: { type: "string", minLength: 1, maxLength: 255 },
      mode: { type: "string", enum: ["strict", "lenient"] },
      priority: { type: "integer", minimum: 1, maximum: 10 },
      parentId: { type: ["string", "null"] },
      tags: { type: "array", items: { type: "string" } },
      filter: { anyOf: [{ type: "string" }, { type: "number" }] },
    },
  },
  output: {
    type: "object",
    required: ["id", "name", "status"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      status: { type: "string", enum: ["ok", "queued"] },
      revision: { type: "number" },
      note: { type: ["string", "null"] },
      items: {
        type: "array",
        items: {
          type: "object",
          required: ["key"],
          properties: { key: { type: "string" }, value: { type: "string" } },
        },
      },
    },
  },
  ...overrides,
});

const sampleEvent = (overrides = {}) => ({
  type: "drive.file.renamed",
  version: 1,
  description: "A Drive file was renamed.",
  data: {
    type: "object",
    required: ["fileId", "name"],
    properties: {
      fileId: { type: "string" },
      name: { type: "string" },
    },
  },
  ...overrides,
});

const sampleRoutes = {
  "GET /healthz": { method: "GET", path: "/healthz" },
  "POST /workspace-api/capabilities/drive.file.rename": {
    method: "POST",
    path: "/workspace-api/capabilities/drive.file.rename",
  },
};

const makeSnapshot = (opts = {}) =>
  buildContractSnapshot({
    capabilities: opts.capabilities ?? [sampleCapability()],
    events: opts.events ?? [sampleEvent()],
    httpRoutes: opts.httpRoutes ?? sampleRoutes,
    mode: opts.mode ?? "frozen",
    release: opts.release ?? "1.0.0",
    frozenAt: opts.frozenAt ?? "2026-12-05T00:00:00.000Z",
  });

test("buildContractSnapshot produces deterministic fingerprints independent of key order and prose descriptions", () => {
  const capA = sampleCapability({
    channels: ["automation", "cli", "mcp", "http"],
    input: {
      properties: { name: { type: "string", description: "Original text" }, id: { type: "string" } },
      required: ["name", "id"],
      type: "object",
      title: "Input A",
    },
  });
  const capB = sampleCapability({
    channels: ["http", "mcp", "cli", "automation"],
    input: {
      type: "object",
      required: ["id", "name"],
      properties: { id: { type: "string", description: "Updated doc prose" }, name: { type: "string", title: "Filename" } },
    },
  });
  const snapA = makeSnapshot({ capabilities: [capA] });
  const snapB = makeSnapshot({ capabilities: [capB] });
  assert.equal(snapA.fingerprint, snapB.fingerprint);
  assert.equal(snapA.fingerprint.length, 64);
});

test("extractHttpRoutes extracts sorted uppercase METHOD + path entries and ignores non-HTTP OpenAPI keys", () => {
  const spec = {
    paths: {
      "/readyz": { get: {}, summary: "Readiness probe" },
      "/workspace-api/files/{id}": { patch: {}, get: {}, delete: {}, parameters: [] },
    },
  };
  assert.deepEqual(extractHttpRoutes(spec), {
    "DELETE /workspace-api/files/{id}": { method: "DELETE", path: "/workspace-api/files/{id}" },
    "GET /readyz": { method: "GET", path: "/readyz" },
    "GET /workspace-api/files/{id}": { method: "GET", path: "/workspace-api/files/{id}" },
    "PATCH /workspace-api/files/{id}": { method: "PATCH", path: "/workspace-api/files/{id}" },
  });
});

test("diffContracts catches removed capabilities, events, channels, HTTP routes, and metadata regressions (STB-003)", () => {
  const base = makeSnapshot();

  // Removed capability, event, and HTTP route.
  const removedAll = makeSnapshot({ capabilities: [], events: [], httpRoutes: {} });
  const diff1 = diffContracts(base, removedAll);
  assert.deepEqual(diff1.breaking.map((b) => b.code).sort(), [
    "capability.removed",
    "event.removed",
    "http.route_removed",
    "http.route_removed",
  ]);

  // Removed channel + kind/execution/idempotency/effect regressions.
  const regressed = makeSnapshot({
    capabilities: [
      sampleCapability({
        channels: ["http", "cli", "automation"], // removed mcp
        kind: "query",
        execution: "task",
        idempotent: false,
        effect: "destructive",
      }),
    ],
  });
  const diff2 = diffContracts(base, regressed);
  assert.deepEqual(diff2.breaking.map((b) => b.code).sort(), [
    "capability.channel_removed",
    "capability.effect_escalated",
    "capability.execution_changed",
    "capability.idempotency_removed",
    "capability.kind_changed",
  ]);
});

test("diffContracts catches breaking input schema changes (newly required, removed field, narrowed type/enum/union, tightened constraints)", () => {
  const base = makeSnapshot();
  const baseCap = sampleCapability();
  const next = makeSnapshot({
    capabilities: [
      sampleCapability({
        input: {
          ...baseCap.input,
          additionalProperties: false,
          required: ["id", "name", "mode"], // mode became required
          properties: {
            id: { type: "string", minLength: 5 }, // minLength tightened
            name: { type: "string", minLength: 1, maxLength: 100 }, // maxLength tightened
            mode: { type: "string", enum: ["strict"] }, // enum narrowed
            priority: { type: "integer", minimum: 2, maximum: 5 }, // bounds tightened
            parentId: { type: "string" }, // null removed -> type narrowed
            // tags removed -> property_removed
            filter: { anyOf: [{ type: "string" }] }, // union narrowed
          },
        },
      }),
    ],
  });

  const diff = diffContracts(base, next);
  const codes = new Set(diff.breaking.map((b) => b.code));
  assert.ok(codes.has("input.additional_properties_disallowed"));
  assert.ok(codes.has("input.required_added"));
  assert.ok(codes.has("input.property_removed"));
  assert.ok(codes.has("input.enum_narrowed"));
  assert.ok(codes.has("input.type_narrowed"));
  assert.ok(codes.has("input.constraint_tightened"));
  assert.ok(codes.has("input.union_narrowed"));
});

test("diffContracts catches breaking output and event schema changes (removed property, optionalized required, incompatible type/enum)", () => {
  const base = makeSnapshot();
  const baseCap = sampleCapability();
  const next = makeSnapshot({
    capabilities: [
      sampleCapability({
        output: {
          ...baseCap.output,
          required: ["id"], // name and status no longer required
          properties: {
            id: { type: "number" }, // incompatible type
            name: { type: "string" },
            status: { type: "string", enum: ["ok", "queued", "aborted"] }, // unexpected enum value in output
            // revision removed
            note: { type: ["string", "null"] },
            items: {
              type: "array",
              items: {
                type: "object",
                required: ["key"],
                properties: { key: { type: "string" } }, // nested item.value removed
              },
            },
          },
        },
      }),
    ],
    events: [
      sampleEvent({
        data: {
          type: "object",
          required: ["fileId"],
          properties: {
            fileId: { type: "integer" }, // incompatible type in event data
            // name removed from event data
          },
        },
      }),
    ],
  });

  const diff = diffContracts(base, next);
  const codes = diff.breaking.map((b) => `${b.area}:${b.code}`);
  assert.ok(codes.includes("capability:output.type_incompatible"));
  assert.ok(codes.includes("capability:output.required_removed"));
  assert.ok(codes.includes("capability:output.enum_widened"));
  assert.ok(codes.includes("capability:output.property_removed"));
  assert.ok(codes.includes("event:event.type_incompatible"));
  assert.ok(codes.includes("event:event.property_removed"));
});

test("diffContracts allows purely additive evolution (optional input, new output, widened union/enum/type, new capability/event/route)", () => {
  const base = makeSnapshot();
  const baseCap = sampleCapability();
  const evolved = makeSnapshot({
    capabilities: [
      sampleCapability({
        input: {
          ...baseCap.input,
          required: ["id"], // name became optional (additive)
          properties: {
            ...baseCap.input.properties,
            id: { type: "string", minLength: 1 },
            name: { type: "string", minLength: 1, maxLength: 512 }, // maxLength relaxed
            mode: { type: "string", enum: ["strict", "lenient", "auto"] }, // enum widened
            priority: { type: "number", minimum: 0, maximum: 100 }, // integer -> number widened & bounds relaxed
            parentId: { type: ["string", "null"] },
            tags: { type: "array", items: { type: "string" } },
            filter: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] }, // union widened
            reason: { type: "string" }, // new optional input field
          },
        },
        output: {
          ...baseCap.output,
          required: ["id", "name", "status"],
          properties: {
            ...baseCap.output.properties,
            revision: { type: "integer" }, // number -> integer narrowed in output (covariant safe)
            note: { type: "string" }, // string|null -> string narrowed in output (covariant safe)
            updatedAt: { type: "number" }, // new output field
          },
        },
      }),
      sampleCapability({ id: "drive.file.archive" }), // new capability
    ],
    events: [
      sampleEvent({
        data: {
          type: "object",
          required: ["fileId", "name"],
          properties: {
            fileId: { type: "string" },
            name: { type: "string" },
            previousName: { type: "string" }, // new event field
          },
        },
      }),
      sampleEvent({ type: "drive.file.archived" }), // new event
    ],
    httpRoutes: {
      ...sampleRoutes,
      "POST /workspace-api/capabilities/drive.file.archive": {
        method: "POST",
        path: "/workspace-api/capabilities/drive.file.archive",
      },
    },
  });

  const diff = diffContracts(base, evolved);
  assert.deepEqual(diff.breaking, []);
  const additiveCodes = new Set(diff.additive.map((a) => a.code));
  assert.ok(additiveCodes.has("capability.added"));
  assert.ok(additiveCodes.has("event.added"));
  assert.ok(additiveCodes.has("http.route_added"));
  assert.ok(additiveCodes.has("input.property_added"));
  assert.ok(additiveCodes.has("input.required_removed"));
  assert.ok(additiveCodes.has("input.enum_widened"));
  assert.ok(additiveCodes.has("input.type_widened"));
  assert.ok(additiveCodes.has("input.union_widened"));
  assert.ok(additiveCodes.has("output.property_added"));
  assert.ok(additiveCodes.has("event.property_added"));
});

test("evaluateContractBaseline respects pre-release mode and enforces breaking-change failures in frozen mode", () => {
  const base = makeSnapshot({ mode: "frozen", release: "1.0.0" });
  const broken = makeSnapshot({ capabilities: [] });

  // Pre-release placeholder permits changes before v1.0 release day (#1153).
  const preRes = evaluateContractBaseline(broken, buildPreReleaseContractBaseline());
  assert.equal(preRes.ok, true);
  assert.equal(preRes.mode, "pre-release");
  assert.equal(preRes.problems.length, 0);

  // Frozen baseline rejects breaking changes.
  const frozenFail = evaluateContractBaseline(broken, base);
  assert.equal(frozenFail.ok, false);
  assert.equal(frozenFail.mode, "frozen");
  assert.equal(frozenFail.release, "1.0.0");
  assert.match(frozenFail.problems.join("\n"), /capability\.removed/);

  // Frozen baseline passes when current matches or evolves additively.
  const frozenPass = evaluateContractBaseline(base, base);
  assert.equal(frozenPass.ok, true);
  assert.deepEqual(frozenPass.problems, []);
});
