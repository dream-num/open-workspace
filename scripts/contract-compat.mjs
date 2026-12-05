// Public HTTP, MCP, CLI, and event contract snapshotter and breaking-change detector (BP45, STB-003).
//
// Captures a deterministic contract fingerprint over:
//   - every registered capability (version, kind, effect, execution, idempotent, channels, input/output JSON Schemas),
//   - every declared event (version, data JSON Schema), and
//   - every registered HTTP route (METHOD + OpenAPI path).
//
// In `pre-release` mode (before v1.0 release cutover, tracked in #1153):
//   - computes and validates the live contract snapshot and fingerprint without blocking pre-release iteration.
// In `frozen` mode (once the owner runs `pnpm stability:freeze --release <version>` on release day):
//   - fails on any breaking change detected by `diffContracts(baseline, current)` while permitting additive evolution.
//
// Usage:
//   node --experimental-strip-types scripts/contract-compat.mjs [--check] [--baseline <path>]
//   node --experimental-strip-types scripts/contract-compat.mjs --write-baseline [--freeze] [--release <version>] [--out <path>]
//   node --experimental-strip-types scripts/contract-compat.mjs --init-pre-release [--out <path>]
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
export const DEFAULT_CONTRACT_BASELINE_PATH = join(root, "scripts", "contract-baseline.json");

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const COSMETIC_SCHEMA_KEYS = new Set(["description", "title", "examples", "$comment"]);
const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const LITERAL_VALUE_KEYS = new Set(["const", "enum", "default"]);
const SUBSCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
const SUBSCHEMA_SINGLE_KEYS = new Set(["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"]);
const EFFECT_SEVERITY = { none: 0, write: 1, external: 2, destructive: 3 };

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Atomically writes text to `filePath` via a sibling temp file and rename. */
function writeFileAtomic(filePath, content) {
  const tmpPath = join(dirname(filePath), `.${relative(dirname(filePath), filePath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

/** Recursively sorts object keys on literal JSON values without stripping any keys or reordering arrays. */
function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const raw = value[key];
    if (raw === undefined) continue;
    out[key] = canonicalizeValue(raw);
  }
  return out;
}

/** Canonicalizes a map of named subschemas (e.g. `properties`, `$defs`), preserving every key including `title`/`description`. */
function canonicalizeSchemaMap(map) {
  const out = {};
  for (const key of Object.keys(map).sort()) {
    const raw = map[key];
    if (raw === undefined) continue;
    out[key] = isPlainObject(raw) ? canonicalizeSchema(raw) : canonicalizeValue(raw);
  }
  return out;
}

/**
 * Canonicalizes a JSON Schema object by stripping prose-only metadata on schema nodes themselves while
 * preserving all property/definition names and literal values (`const`, `enum`, `default`) intact.
 */
export function canonicalizeSchema(value) {
  if (Array.isArray(value)) return value.map(canonicalizeSchema);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (COSMETIC_SCHEMA_KEYS.has(key)) continue;
    const raw = value[key];
    if (raw === undefined) continue;
    if (SCHEMA_MAP_KEYS.has(key)) {
      out[key] = isPlainObject(raw) ? canonicalizeSchemaMap(raw) : canonicalizeValue(raw);
    } else if (LITERAL_VALUE_KEYS.has(key)) {
      out[key] = canonicalizeValue(raw);
    } else if (key === "required" && Array.isArray(raw)) {
      out[key] = [...new Set(raw)].sort();
    } else if (key === "type" && Array.isArray(raw)) {
      out[key] = [...new Set(raw)].sort();
    } else if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(raw)) {
      out[key] = raw.map((entry) => (isPlainObject(entry) ? canonicalizeSchema(entry) : canonicalizeValue(entry)));
    } else if (SUBSCHEMA_SINGLE_KEYS.has(key)) {
      out[key] = isPlainObject(raw) ? canonicalizeSchema(raw) : canonicalizeValue(raw);
    } else {
      out[key] = canonicalizeValue(raw);
    }
  }
  return out;
}

/** Deterministic canonical JSON serialization with sorted object keys. */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Extracts a sorted map of `"METHOD /path" -> { method, path }` from a Fastify OpenAPI spec. */
export function extractHttpRoutes(openApiSpec) {
  const routes = {};
  const paths = openApiSpec?.paths ?? {};
  for (const path of Object.keys(paths).sort()) {
    const operations = paths[path];
    if (!isPlainObject(operations)) continue;
    for (const key of Object.keys(operations).sort()) {
      const lower = key.toLowerCase();
      if (!HTTP_METHODS.has(lower)) continue;
      const method = lower.toUpperCase();
      routes[`${method} ${path}`] = { method, path };
    }
  }
  return routes;
}

/** Builds a deterministic contract snapshot and SHA-256 fingerprint from server catalog data. */
export function buildContractSnapshot({
  capabilities = [],
  events = [],
  httpRoutes = {},
  mode = "pre-release",
  release = null,
  frozenAt = null,
} = {}) {
  const capMap = {};
  for (const def of [...capabilities].sort((a, b) => a.id.localeCompare(b.id))) {
    capMap[def.id] = {
      version: def.version ?? 1,
      module: def.module ?? "",
      kind: def.kind,
      effect: def.effect,
      execution: def.execution ?? "inline",
      idempotent: Boolean(def.idempotent),
      openWorld: Boolean(def.openWorld),
      channels: [...new Set(def.channels ?? [])].sort(),
      input: canonicalizeSchema(def.input ?? { type: "object", properties: {} }),
      output: canonicalizeSchema(def.output ?? {}),
    };
  }
  const eventMap = {};
  for (const ev of [...events].sort((a, b) => a.type.localeCompare(b.type))) {
    eventMap[ev.type] = {
      version: ev.version ?? 1,
      data: canonicalizeSchema(ev.data ?? { type: "object", properties: {} }),
    };
  }
  const routeMap = {};
  for (const key of Object.keys(httpRoutes).sort()) {
    const entry = httpRoutes[key];
    if (isPlainObject(entry) && typeof entry.method === "string" && typeof entry.path === "string") {
      routeMap[key] = { method: entry.method.toUpperCase(), path: entry.path };
    }
  }
  const fingerprint = createHash("sha256")
    .update(stableStringify({ capabilities: capMap, events: eventMap, httpRoutes: routeMap }), "utf8")
    .digest("hex");

  return {
    schemaVersion: 1,
    mode,
    release,
    frozenAt,
    fingerprint,
    capabilities: capMap,
    events: eventMap,
    httpRoutes: routeMap,
  };
}

/** Builds a lean pre-release placeholder baseline (used before v1.0 cutover, #1153). */
export function buildPreReleaseContractBaseline() {
  return {
    schemaVersion: 1,
    mode: "pre-release",
    release: null,
    frozenAt: null,
    fingerprint: null,
    capabilities: {},
    events: {},
    httpRoutes: {},
  };
}

function jsonTypeOfValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** Extracts the declared JSON Schema types of a schema node, or `null` when unconstrained. */
function allowedTypesOf(schema) {
  if (!isPlainObject(schema)) return null;
  const types = new Set();
  if (typeof schema.type === "string") types.add(schema.type);
  else if (Array.isArray(schema.type)) for (const t of schema.type) if (typeof t === "string") types.add(t);
  if (schema.nullable === true && types.size > 0) types.add("null");
  if ("const" in schema) types.add(jsonTypeOfValue(schema.const));
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    for (const v of schema.enum) types.add(jsonTypeOfValue(v));
  }
  return types.size > 0 ? types : null;
}

/** Returns true iff every type in `narrower` is permitted by `broader` (with `number` subsuming `integer`). */
function typesSubsume(broader, narrower) {
  if (broader === null) return true;
  if (narrower === null) return false;
  for (const t of narrower) {
    if (broader.has(t)) continue;
    if (t === "integer" && broader.has("number")) continue;
    return false;
  }
  return true;
}

function unionBranches(schema) {
  if (!isPlainObject(schema)) return null;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) return schema.anyOf;
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) return schema.oneOf;
  return null;
}

function valueSetKeys(values) {
  return new Map(values.map((v) => [stableStringify(v), v]));
}

/**
 * Recursively compares two JSON Schemas:
 *   - `variance === "contravariant"` (inputs): `cur` must accept every value valid under `base`.
 *   - `variance === "covariant"` (outputs, event data): every value produced by `cur` must be valid under `base`.
 */
function compareSchemas(baseRaw, curRaw, variance, path, target, area, out) {
  const base = isPlainObject(baseRaw) ? baseRaw : {};
  const cur = isPlainObject(curRaw) ? curRaw : {};
  const prefix = variance === "contravariant" ? "input" : area === "event" ? "event" : "output";

  // 1. Handle union branches (`anyOf` / `oneOf`).
  // When BOTH sides declare a union, compare the union branches and continue checking sibling keywords
  // (`type`, `properties`, `required`, `additionalProperties`, `items`, constraints). Return early only
  // when one side is a union and the other side is not.
  const baseBranches = unionBranches(base);
  const curBranches = unionBranches(cur);
  if (baseBranches || curBranches) {
    const left = baseBranches ?? [base];
    const right = curBranches ?? [cur];
    const bothUnions = Boolean(baseBranches && curBranches);
    if (variance === "contravariant") {
      // Every previously accepted branch must still be accepted by at least one new branch.
      let unionBroken = false;
      for (const oldBranch of left) {
        const matched = right.some((newBranch) => {
          const probe = { breaking: [], additive: [] };
          compareSchemas(oldBranch, newBranch, "contravariant", path, target, area, probe);
          return probe.breaking.length === 0;
        });
        if (!matched) {
          out.breaking.push({
            area, target, code: `${prefix}.union_narrowed`,
            message: `${target} ${path}: union schema narrowed; a previously accepted variant is no longer accepted`,
          });
          unionBroken = true;
          break;
        }
      }
      if (!unionBroken && right.length > left.length) {
        out.additive.push({
          area, target, code: `${prefix}.union_widened`,
          message: `${target} ${path}: union schema widened from ${left.length} to ${right.length} variants`,
        });
      }
    } else {
      // Covariant: every branch the server may now emit must satisfy at least one previously documented branch.
      for (const newBranch of right) {
        const matched = left.some((oldBranch) => {
          const probe = { breaking: [], additive: [] };
          compareSchemas(oldBranch, newBranch, "covariant", path, target, area, probe);
          return probe.breaking.length === 0;
        });
        if (!matched) {
          out.breaking.push({
            area, target, code: `${prefix}.union_incompatible`,
            message: `${target} ${path}: union schema now emits a variant incompatible with the baseline`,
          });
          break;
        }
      }
    }
    if (!bothUnions) return;
  }

  // 2. Compare primitive / union `type` sets.
  const baseTypes = allowedTypesOf(base);
  const curTypes = allowedTypesOf(cur);
  if (variance === "contravariant") {
    if (!typesSubsume(curTypes, baseTypes)) {
      const from = baseTypes ? [...baseTypes].sort().join("|") : "any";
      const to = curTypes ? [...curTypes].sort().join("|") : "any";
      out.breaking.push({
        area, target, code: `${prefix}.type_narrowed`,
        message: `${target} ${path}: input type changed incompatibly from ${from} to ${to}`,
      });
      return;
    }
    if (baseTypes && (curTypes === null || !typesSubsume(baseTypes, curTypes))) {
      const from = [...baseTypes].sort().join("|");
      const to = curTypes ? [...curTypes].sort().join("|") : "any";
      out.additive.push({
        area, target, code: `${prefix}.type_widened`,
        message: `${target} ${path}: input type widened from ${from} to ${to}`,
      });
    }
  } else {
    if (!typesSubsume(baseTypes, curTypes)) {
      const from = baseTypes ? [...baseTypes].sort().join("|") : "any";
      const to = curTypes ? [...curTypes].sort().join("|") : "any";
      out.breaking.push({
        area, target, code: `${prefix}.type_incompatible`,
        message: `${target} ${path}: ${prefix} type changed incompatibly from ${from} to ${to}`,
      });
      return;
    }
  }

  // 3. Compare `const`.
  if ("const" in base || "const" in cur) {
    if ("const" in base && "const" in cur) {
      if (stableStringify(base.const) !== stableStringify(cur.const)) {
        out.breaking.push({
          area, target, code: `${prefix}.const_changed`,
          message: `${target} ${path}: const changed from ${JSON.stringify(base.const)} to ${JSON.stringify(cur.const)}`,
        });
      }
    } else if (variance === "contravariant" && "const" in cur) {
      out.breaking.push({
        area, target, code: `${prefix}.const_added`,
        message: `${target} ${path}: input restricted to const ${JSON.stringify(cur.const)}`,
      });
    } else if (variance === "covariant" && "const" in base) {
      out.breaking.push({
        area, target, code: `${prefix}.const_removed`,
        message: `${target} ${path}: ${prefix} no longer guaranteed to equal const ${JSON.stringify(base.const)}`,
      });
    }
  }

  // 4. Compare `enum`.
  const baseEnum = Array.isArray(base.enum) ? valueSetKeys(base.enum) : null;
  const curEnum = Array.isArray(cur.enum) ? valueSetKeys(cur.enum) : null;
  if (variance === "contravariant") {
    if (baseEnum && curEnum) {
      for (const [key, value] of baseEnum) {
        if (!curEnum.has(key)) {
          out.breaking.push({
            area, target, code: `${prefix}.enum_narrowed`,
            message: `${target} ${path}: input enum value ${JSON.stringify(value)} was removed`,
          });
        }
      }
      for (const [key, value] of curEnum) {
        if (!baseEnum.has(key)) {
          out.additive.push({
            area, target, code: `${prefix}.enum_widened`,
            message: `${target} ${path}: input enum value ${JSON.stringify(value)} was added`,
          });
        }
      }
    } else if (!baseEnum && curEnum) {
      out.breaking.push({
        area, target, code: `${prefix}.enum_narrowed`,
        message: `${target} ${path}: input restricted to enum [${cur.enum.map((v) => JSON.stringify(v)).join(", ")}]`,
      });
    } else if (baseEnum && !curEnum) {
      out.additive.push({
        area, target, code: `${prefix}.enum_widened`,
        message: `${target} ${path}: input enum restriction was lifted`,
      });
    }
  } else {
    if (baseEnum && curEnum) {
      for (const [key, value] of curEnum) {
        if (!baseEnum.has(key)) {
          out.breaking.push({
            area, target, code: `${prefix}.enum_widened`,
            message: `${target} ${path}: ${prefix} enum added unexpected value ${JSON.stringify(value)}`,
          });
        }
      }
    } else if (baseEnum && !curEnum) {
      out.breaking.push({
        area, target, code: `${prefix}.enum_widened`,
        message: `${target} ${path}: ${prefix} enum guarantee was removed`,
      });
    }
  }

  // 5. Compare contravariant input constraints (tightening breaks callers).
  if (variance === "contravariant") {
    for (const [kw, label] of [["minLength", "minLength"], ["minimum", "minimum"], ["minItems", "minItems"]]) {
      if (typeof cur[kw] === "number" && (typeof base[kw] !== "number" || cur[kw] > base[kw])) {
        out.breaking.push({
          area, target, code: `${prefix}.constraint_tightened`,
          message: `${target} ${path}: input ${label} tightened from ${base[kw] ?? "none"} to ${cur[kw]}`,
        });
      }
    }
    for (const [kw, label] of [["maxLength", "maxLength"], ["maximum", "maximum"], ["maxItems", "maxItems"]]) {
      if (typeof cur[kw] === "number" && (typeof base[kw] !== "number" || cur[kw] < base[kw])) {
        out.breaking.push({
          area, target, code: `${prefix}.constraint_tightened`,
          message: `${target} ${path}: input ${label} tightened from ${base[kw] ?? "none"} to ${cur[kw]}`,
        });
      }
    }
    for (const kw of ["pattern", "format"]) {
      if (typeof cur[kw] === "string" && cur[kw] !== base[kw]) {
        out.breaking.push({
          area, target, code: `${prefix}.constraint_tightened`,
          message: `${target} ${path}: input ${kw} changed from ${JSON.stringify(base[kw] ?? null)} to ${JSON.stringify(cur[kw])}`,
        });
      }
    }
  }

  // 5b. Compare `additionalProperties` (boolean or schema-valued; omitted/`true` means `{}`).
  const baseAp = base.additionalProperties === undefined ? true : base.additionalProperties;
  const curAp = cur.additionalProperties === undefined ? true : cur.additionalProperties;
  if (baseAp !== false || curAp !== false) {
    if (variance === "contravariant") {
      if (baseAp !== false && curAp === false) {
        out.breaking.push({
          area, target, code: `${prefix}.additional_properties_disallowed`,
          message: `${target} ${path}: input now rejects additionalProperties`,
        });
      } else if (baseAp === false && curAp !== false) {
        out.additive.push({
          area, target, code: `${prefix}.additional_properties_allowed`,
          message: `${target} ${path}: input now accepts additionalProperties`,
        });
      } else if (isPlainObject(baseAp) || isPlainObject(curAp)) {
        compareSchemas(
          isPlainObject(baseAp) ? baseAp : {},
          isPlainObject(curAp) ? curAp : {},
          "contravariant",
          `${path}.*`,
          target,
          area,
          out,
        );
      }
    } else {
      if (baseAp === false && curAp !== false) {
        out.breaking.push({
          area, target, code: `${prefix}.additional_properties_widened`,
          message: `${target} ${path}: ${prefix} now allows additionalProperties that were previously forbidden`,
        });
      } else if (baseAp !== false && curAp !== false && (isPlainObject(baseAp) || isPlainObject(curAp))) {
        compareSchemas(
          isPlainObject(baseAp) ? baseAp : {},
          isPlainObject(curAp) ? curAp : {},
          "covariant",
          `${path}.*`,
          target,
          area,
          out,
        );
      }
    }
  }

  // 6. Compare object properties and `required`.
  const baseProps = isPlainObject(base.properties) ? base.properties : {};
  const curProps = isPlainObject(cur.properties) ? cur.properties : {};
  const baseReq = new Set(Array.isArray(base.required) ? base.required : []);
  const curReq = new Set(Array.isArray(cur.required) ? cur.required : []);

  if (variance === "contravariant") {
    for (const field of [...curReq].sort()) {
      if (!baseReq.has(field)) {
        out.breaking.push({
          area, target, code: `${prefix}.required_added`,
          message: `${target} ${path}.${field}: input property became required`,
        });
      }
    }
    for (const field of [...baseReq].sort()) {
      if (!curReq.has(field)) {
        out.additive.push({
          area, target, code: `${prefix}.required_removed`,
          message: `${target} ${path}.${field}: input property became optional`,
        });
      }
    }
    for (const field of Object.keys(baseProps).sort()) {
      if (!Object.hasOwn(curProps, field)) {
        out.breaking.push({
          area, target, code: `${prefix}.property_removed`,
          message: `${target} ${path}.${field}: declared input property was removed`,
        });
      } else {
        compareSchemas(baseProps[field], curProps[field], "contravariant", `${path}.${field}`, target, area, out);
      }
    }
    for (const field of Object.keys(curProps).sort()) {
      if (!Object.hasOwn(baseProps, field) && !curReq.has(field)) {
        out.additive.push({
          area, target, code: `${prefix}.property_added`,
          message: `${target} ${path}.${field}: optional input property was added`,
        });
      }
    }
  } else {
    for (const field of Object.keys(baseProps).sort()) {
      if (!Object.hasOwn(curProps, field)) {
        out.breaking.push({
          area, target, code: `${prefix}.property_removed`,
          message: `${target} ${path}.${field}: ${prefix} property was removed`,
        });
      } else {
        if (baseReq.has(field) && !curReq.has(field)) {
          out.breaking.push({
            area, target, code: `${prefix}.required_removed`,
            message: `${target} ${path}.${field}: previously required ${prefix} property became optional`,
          });
        }
        compareSchemas(baseProps[field], curProps[field], "covariant", `${path}.${field}`, target, area, out);
      }
    }
    for (const field of Object.keys(curProps).sort()) {
      if (!Object.hasOwn(baseProps, field)) {
        out.additive.push({
          area, target, code: `${prefix}.property_added`,
          message: `${target} ${path}.${field}: ${prefix} property was added`,
        });
      }
    }
  }

  // 7. Compare array `items` (including one-sided `items` transitions against unconstrained `{}`).
  if (isPlainObject(base.items) || isPlainObject(cur.items)) {
    compareSchemas(
      isPlainObject(base.items) ? base.items : {},
      isPlainObject(cur.items) ? cur.items : {},
      variance,
      `${path}[]`,
      target,
      area,
      out,
    );
  }
}

/**
 * Pure breaking-change detector comparing a baseline contract snapshot with a current snapshot.
 * Returns `{ breaking, additive }` listing every incompatible and additive change.
 */
export function diffContracts(baseline, current) {
  const out = { breaking: [], additive: [] };
  const baseCaps = baseline?.capabilities ?? {};
  const curCaps = current?.capabilities ?? {};

  for (const id of Object.keys(baseCaps).sort()) {
    if (!Object.hasOwn(curCaps, id)) {
      out.breaking.push({
        area: "capability", target: id, code: "capability.removed",
        message: `capability "${id}" was removed`,
      });
      continue;
    }
    const oldCap = baseCaps[id];
    const newCap = curCaps[id];

    if (oldCap.kind !== newCap.kind) {
      out.breaking.push({
        area: "capability", target: id, code: "capability.kind_changed",
        message: `capability "${id}" changed kind from "${oldCap.kind}" to "${newCap.kind}"`,
      });
    }
    if (oldCap.execution !== newCap.execution) {
      out.breaking.push({
        area: "capability", target: id, code: "capability.execution_changed",
        message: `capability "${id}" changed execution from "${oldCap.execution}" to "${newCap.execution}"`,
      });
    }
    if (oldCap.idempotent === true && newCap.idempotent === false) {
      out.breaking.push({
        area: "capability", target: id, code: "capability.idempotency_removed",
        message: `capability "${id}" is no longer idempotent`,
      });
    }
    if ((EFFECT_SEVERITY[newCap.effect] ?? 0) > (EFFECT_SEVERITY[oldCap.effect] ?? 0)) {
      out.breaking.push({
        area: "capability", target: id, code: "capability.effect_escalated",
        message: `capability "${id}" escalated effect from "${oldCap.effect}" to "${newCap.effect}"`,
      });
    }

    const oldChannels = new Set(oldCap.channels ?? []);
    const newChannels = new Set(newCap.channels ?? []);
    for (const ch of [...oldChannels].sort()) {
      if (!newChannels.has(ch)) {
        out.breaking.push({
          area: "capability", target: id, code: "capability.channel_removed",
          message: `capability "${id}" removed channel "${ch}"`,
        });
      }
    }
    for (const ch of [...newChannels].sort()) {
      if (!oldChannels.has(ch)) {
        out.additive.push({
          area: "capability", target: id, code: "capability.channel_added",
          message: `capability "${id}" added channel "${ch}"`,
        });
      }
    }

    compareSchemas(oldCap.input, newCap.input, "contravariant", "input", id, "capability", out);
    compareSchemas(oldCap.output, newCap.output, "covariant", "output", id, "capability", out);
  }
  for (const id of Object.keys(curCaps).sort()) {
    if (!Object.hasOwn(baseCaps, id)) {
      out.additive.push({
        area: "capability", target: id, code: "capability.added",
        message: `capability "${id}" was added`,
      });
    }
  }

  // Events.
  const baseEvents = baseline?.events ?? {};
  const curEvents = current?.events ?? {};
  for (const type of Object.keys(baseEvents).sort()) {
    if (!Object.hasOwn(curEvents, type)) {
      out.breaking.push({
        area: "event", target: type, code: "event.removed",
        message: `event "${type}" was removed`,
      });
      continue;
    }
    compareSchemas(baseEvents[type].data, curEvents[type].data, "covariant", "data", type, "event", out);
  }
  for (const type of Object.keys(curEvents).sort()) {
    if (!Object.hasOwn(baseEvents, type)) {
      out.additive.push({
        area: "event", target: type, code: "event.added",
        message: `event "${type}" was added`,
      });
    }
  }

  // HTTP routes.
  const baseRoutes = baseline?.httpRoutes ?? {};
  const curRoutes = current?.httpRoutes ?? {};
  for (const key of Object.keys(baseRoutes).sort()) {
    if (!Object.hasOwn(curRoutes, key)) {
      out.breaking.push({
        area: "http", target: key, code: "http.route_removed",
        message: `HTTP route "${key}" was removed`,
      });
    }
  }
  for (const key of Object.keys(curRoutes).sort()) {
    if (!Object.hasOwn(baseRoutes, key)) {
      out.additive.push({
        area: "http", target: key, code: "http.route_added",
        message: `HTTP route "${key}" was added`,
      });
    }
  }

  return out;
}

/** Evaluates `currentSnapshot` against `baseline` respecting `pre-release` vs `frozen` mode. */
export function evaluateContractBaseline(currentSnapshot, baseline) {
  if (!baseline || typeof baseline !== "object") {
    return { ok: false, problems: ["contract baseline must be a JSON object"], breaking: [], additive: [] };
  }
  if (baseline.schemaVersion !== 1) {
    return { ok: false, problems: [`unsupported contract baseline schemaVersion: ${JSON.stringify(baseline.schemaVersion)}`], breaking: [], additive: [] };
  }
  if (baseline.mode !== "pre-release" && baseline.mode !== "frozen") {
    return { ok: false, problems: [`invalid contract baseline mode: ${JSON.stringify(baseline.mode)}`], breaking: [], additive: [] };
  }
  if (baseline.mode === "pre-release") {
    return {
      ok: true,
      mode: "pre-release",
      release: null,
      fingerprint: currentSnapshot.fingerprint,
      problems: [],
      breaking: [],
      additive: [],
    };
  }
  const diff = diffContracts(baseline, currentSnapshot);
  return {
    ok: diff.breaking.length === 0,
    mode: "frozen",
    release: baseline.release ?? null,
    fingerprint: currentSnapshot.fingerprint,
    problems: diff.breaking.map((item) => `[${item.code}] ${item.message}`),
    breaking: diff.breaking,
    additive: diff.additive,
  };
}

/** Checks an already-loaded server catalog against the contract baseline file (used by `scripts/capabilities.mjs`). */
export function checkCatalogContracts(catalog, baselinePath = DEFAULT_CONTRACT_BASELINE_PATH) {
  const snapshot = buildContractSnapshot({
    capabilities: catalog.capabilities,
    events: catalog.events,
    httpRoutes: catalog.httpRoutes ?? {},
  });
  if (!existsSync(baselinePath)) {
    return {
      ok: false,
      snapshot,
      problems: [`missing contract baseline at ${baselinePath}`],
      breaking: [],
      additive: [],
    };
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      snapshot,
      problems: [`could not parse ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`],
      breaking: [],
      additive: [],
    };
  }
  const evaluation = evaluateContractBaseline(snapshot, baseline);
  return { ...evaluation, snapshot };
}

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (typeof value !== "string" || !value.trim() || value.startsWith("-")) {
    throw new Error(`${flag} requires a non-empty value`);
  }
  return value.trim();
}

function parseArgs(argv) {
  const flags = {
    action: "check",
    freeze: false,
    release: undefined,
    baselinePath: DEFAULT_CONTRACT_BASELINE_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") flags.action = "check";
    else if (arg === "--write-baseline") flags.action = "write-baseline";
    else if (arg === "--init-pre-release") flags.action = "init-pre-release";
    else if (arg === "--freeze") flags.freeze = true;
    else if (arg === "--release") { flags.release = requireArgValue(argv, i, "--release"); i++; }
    else if (arg === "--baseline" || arg === "--out") { flags.baselinePath = resolve(requireArgValue(argv, i, arg)); i++; }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return flags;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rel = args.baselinePath.startsWith(root) ? relative(root, args.baselinePath) : args.baselinePath;
  if (args.action === "init-pre-release") {
    const placeholder = buildPreReleaseContractBaseline();
    writeFileAtomic(args.baselinePath, `${JSON.stringify(placeholder, null, 2)}\n`);
    console.log(`Pre-release contract baseline written to ${rel}.`);
    return;
  }
  const { loadCatalog } = await import("./capabilities.mjs");
  const catalog = await loadCatalog();
  if (args.action === "write-baseline") {
    const release = args.freeze ? (args.release ?? catalog.version) : null;
    const snapshot = buildContractSnapshot({
      capabilities: catalog.capabilities,
      events: catalog.events,
      httpRoutes: catalog.httpRoutes ?? {},
      mode: args.freeze ? "frozen" : "pre-release",
      release,
      frozenAt: args.freeze ? new Date().toISOString() : null,
    });
    writeFileAtomic(args.baselinePath, `${JSON.stringify(snapshot, null, 2)}\n`);
    const label = args.freeze ? `Frozen contract baseline (release ${release})` : "Contract snapshot";
    console.log(`${label} written to ${rel}: ${Object.keys(snapshot.capabilities).length} capabilities, ${Object.keys(snapshot.events).length} events, ${Object.keys(snapshot.httpRoutes).length} HTTP routes (fingerprint ${snapshot.fingerprint.slice(0, 12)}).`);
    return;
  }
  const result = checkCatalogContracts(catalog, args.baselinePath);
  if (!result.ok) {
    console.error(`${result.problems.length} breaking contract change${result.problems.length === 1 ? "" : "s"} detected (BP45, STB-003):\n  ${result.problems.join("\n  ")}`);
    process.exit(1);
  }
  const tag = result.mode === "frozen" ? `frozen release ${result.release}` : "pre-release mode";
  const caps = Object.keys(result.snapshot.capabilities).length;
  const evs = Object.keys(result.snapshot.events).length;
  const routes = Object.keys(result.snapshot.httpRoutes).length;
  const additiveNote = result.mode === "frozen" ? `, ${result.additive.length} additive change(s)` : "";
  console.log(`Contracts verified (${tag}): ${caps} capabilities, ${evs} events, ${routes} HTTP routes, fingerprint ${result.fingerprint.slice(0, 12)}${additiveNote}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
