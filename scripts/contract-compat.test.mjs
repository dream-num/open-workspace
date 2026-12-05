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

test("canonicalizeSchema strips schema-level prose metadata while preserving properties named title/description/examples/$comment and literal values", () => {
  const withProps = (overrides = {}) =>
    sampleCapability({
      input: {
        type: "object",
        title: "Original input title",
        description: "Original schema prose",
        required: ["title"],
        properties: {
          title: { type: "string", description: "Doc title prose" },
          description: { type: "string", examples: ["hello"] },
          examples: { type: "array", items: { type: "string" } },
          $comment: { type: "string" },
          meta: { const: { title: "fixed", description: "keep-me" } },
        },
        ...overrides.input,
      },
      output: {
        type: "object",
        description: "Original output prose",
        required: ["title", "description"],
        properties: {
          title: { type: "string", title: "Title schema label" },
          description: { type: "string", $comment: "internal note" },
        },
        ...overrides.output,
      },
    });

  // Changing schema-level prose does NOT alter the fingerprint.
  const base = makeSnapshot({ capabilities: [withProps()] });
  const proseEdited = makeSnapshot({
    capabilities: [
      withProps({
        input: {
          type: "object",
          title: "Rewritten input title",
          description: "Completely rewritten schema prose",
          required: ["title"],
          properties: {
            title: { type: "string", description: "Rewritten field prose" },
            description: { type: "string", examples: ["updated example"] },
            examples: { type: "array", items: { type: "string" } },
            $comment: { type: "string" },
            meta: { const: { description: "keep-me", title: "fixed" } },
          },
        },
        output: {
          type: "object",
          description: "Rewritten output prose",
          required: ["title", "description"],
          properties: {
            title: { type: "string", title: "Rewritten label" },
            description: { type: "string", $comment: "other note" },
          },
        },
      }),
    ],
  });
  assert.equal(base.fingerprint, proseEdited.fingerprint);
  assert.deepEqual(diffContracts(base, proseEdited).breaking, []);

  // All real properties named title/description/examples/$comment and literal const keys are preserved.
  const capSnap = base.capabilities["drive.file.rename"];
  assert.ok(Object.hasOwn(capSnap.input.properties, "title"));
  assert.ok(Object.hasOwn(capSnap.input.properties, "description"));
  assert.ok(Object.hasOwn(capSnap.input.properties, "examples"));
  assert.ok(Object.hasOwn(capSnap.input.properties, "$comment"));
  assert.deepEqual(capSnap.input.properties.meta.const, { description: "keep-me", title: "fixed" });
  assert.ok(Object.hasOwn(capSnap.output.properties, "title"));
  assert.ok(Object.hasOwn(capSnap.output.properties, "description"));

  // Removing properties.description on output or changing properties.title type on input IS flagged as breaking.
  const broken = makeSnapshot({
    capabilities: [
      withProps({
        input: {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "number" }, // type changed
            // description removed
            examples: { type: "array", items: { type: "string" } },
            $comment: { type: "string" },
            meta: { const: { title: "changed", description: "keep-me" } },
          },
        },
        output: {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "string" },
            // description removed
          },
        },
      }),
    ],
  });
  const diff = diffContracts(base, broken);
  const codes = new Set(diff.breaking.map((b) => b.code));
  assert.ok(codes.has("input.type_narrowed"));
  assert.ok(codes.has("input.property_removed"));
  assert.ok(codes.has("input.const_changed"));
  assert.ok(codes.has("output.property_removed"));
});

test("compareSchemas evaluates sibling keywords alongside anyOf/oneOf when both sides are unions", () => {
  const capWithUnionAndProps = (inputOverrides = {}, outputOverrides = {}) =>
    sampleCapability({
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          slug: { type: "string" },
          mode: { type: "string" },
        },
        anyOf: [{ required: ["id"] }, { required: ["slug"] }],
        ...inputOverrides,
      },
      output: {
        type: "object",
        required: ["id", "url"],
        properties: {
          id: { type: "string" },
          url: { type: "string" },
        },
        oneOf: [{ required: ["id"] }, { required: ["url"] }],
        ...outputOverrides,
      },
    });

  const base = makeSnapshot({ capabilities: [capWithUnionAndProps()] });
  const brokenSiblings = makeSnapshot({
    capabilities: [
      capWithUnionAndProps(
        {
          required: ["mode"], // newly required sibling property while anyOf stays identical
          properties: {
            id: { type: "string" },
            // slug removed from sibling properties
            mode: { type: "string" },
          },
        },
        {
          properties: {
            id: { type: "string" },
            // url removed from sibling output properties while oneOf stays identical
          },
        },
      ),
    ],
  });

  const diff = diffContracts(base, brokenSiblings);
  const codes = new Set(diff.breaking.map((b) => b.code));
  assert.ok(codes.has("input.required_added"));
  assert.ok(codes.has("input.property_removed"));
  assert.ok(codes.has("output.property_removed"));
});

test("compareSchemas checks schema-valued additionalProperties and one-sided array items in both variances", () => {
  const base = makeSnapshot({
    capabilities: [
      sampleCapability({
        input: {
          type: "object",
          properties: {
            openMap: { type: "object" }, // additionalProperties omitted (any)
            typedMap: { type: "object", additionalProperties: { type: "string" } },
            openList: { type: "array" }, // items omitted (any)
            typedList: { type: "array", items: { type: "string" } },
          },
        },
        output: {
          type: "object",
          properties: {
            closedMap: { type: "object", additionalProperties: false, properties: { a: { type: "string" } } },
            typedMap: { type: "object", additionalProperties: { type: "string" } },
            typedList: { type: "array", items: { type: "string" } },
          },
        },
      }),
    ],
  });

  // Breaking: narrowing open input map/list to typed, changing typed map value type, widening closed/typed output map/list.
  const broken = makeSnapshot({
    capabilities: [
      sampleCapability({
        input: {
          type: "object",
          properties: {
            openMap: { type: "object", additionalProperties: { type: "string" } }, // any -> string breaks callers
            typedMap: { type: "object", additionalProperties: { type: "number" } }, // string -> number breaks callers
            openList: { type: "array", items: { type: "string" } }, // any -> string breaks callers
            typedList: { type: "array", items: { type: "string" } },
          },
        },
        output: {
          type: "object",
          properties: {
            closedMap: { type: "object", additionalProperties: { type: "string" }, properties: { a: { type: "string" } } }, // false -> schema breaks consumers
            typedMap: { type: "object", additionalProperties: true }, // string -> any breaks consumers
            typedList: { type: "array" }, // items removed (string -> any) breaks consumers
          },
        },
      }),
    ],
  });
  const brokenDiff = diffContracts(base, broken);
  assert.equal(brokenDiff.breaking.filter((b) => b.code === "input.type_narrowed").length, 3);
  assert.ok(brokenDiff.breaking.some((b) => b.code === "output.additional_properties_widened"));
  assert.equal(brokenDiff.breaking.filter((b) => b.code === "output.type_incompatible").length, 2);

  // Additive: widening typed input map/list to any, narrowing output map from typed to false.
  const additive = makeSnapshot({
    capabilities: [
      sampleCapability({
        input: {
          type: "object",
          properties: {
            openMap: { type: "object" },
            typedMap: { type: "object", additionalProperties: true }, // string -> any is additive on input
            openList: { type: "array" },
            typedList: { type: "array" }, // string -> any is additive on input
          },
        },
        output: {
          type: "object",
          properties: {
            closedMap: { type: "object", additionalProperties: false, properties: { a: { type: "string" } } },
            typedMap: { type: "object", additionalProperties: false }, // tightening output map is safe
            typedList: { type: "array", items: { type: "string" } },
          },
        },
      }),
    ],
  });
  const additiveDiff = diffContracts(base, additive);
  assert.deepEqual(additiveDiff.breaking, []);
  assert.ok(additiveDiff.additive.some((a) => a.code === "input.type_widened"));
});
