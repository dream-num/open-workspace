// Checks that every capability and every event is described for programs and agents (AGF-001, AGF-002, AGF-011,
// decision 0028). A capability needs:
//   - an input schema: an object that names its fields in `properties`, an empty one when it takes none, each field
//     with a type or a description;
//   - an output schema that says what it answers with: an object's fields, a list's items;
//   - a description written for a model and for a person: what it does, what it answers with, what it needs, in at
//     least DESCRIPTION_FLOOR characters, which a name alone never is;
//   - its effect (`none` for a read, `write`, `external`, `destructive`), whether it is idempotent, and whether it
//     reaches beyond the workspace (`openWorld`), each said, never taken for granted: MCP's annotations come from them;
//   - for each of HTTP, MCP, the command line and flows that it leaves out, the reason, in `leftOut`.
// An event needs a schema of its data that names its fields, each with a type or a description.
// The skills the server gives agents are checked in the same run (scripts/skills.mjs): they name capabilities and
// settings, which are known only once the server is read.
//
// The capabilities are read the way the server has them. The server is put together in this process by the
// composition `pnpm serve` runs (apps/api/src/server.ts), with every module this copy installs and accounts on, on
// a SQLite database in a folder of its own, without listening and without its worker, and its registry is read. A
// module makes its capabilities when it starts, often from shared parts, so reading the sources would miss some.
//
// Usage: node --experimental-strip-types scripts/capabilities.mjs [--parity] [module …]
// Each file named exports modules to add to the server's, to see what the check says about them.
import { Ajv } from "ajv";
import { roles as coreRoles } from "../platform/core/src/access.ts";
import { attentionLevels } from "../platform/core/src/attention.ts";
import { PRIVILEGE_ID_PATTERN, prebuiltAdminRoles, privilegeCoversCapability } from "../platform/core/src/admin-roles.ts";
import { actConditionProblems, actTargetProblems, capabilityActsSchema } from "../platform/core/src/capability.ts";
import { grantVocabularyProblems, isFixtureGrantResourceKind, isGrantResourceKind } from "../platform/core/src/grant.ts";
import { platformAdminPrivileges } from "../platform/server-core/src/admin-roles.ts";
import { platformResourceRoleMappings } from "../platform/server-core/src/resource-roles.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { removeTestDirectory } from "../platform/database/src/testing/directory.ts";
import { checkSkills, EXEMPTIONS, serviceVariables } from "./skills.mjs";
import { checkCatalogContracts, extractHttpRoutes } from "./contract-compat.mjs";

/** The ways in a capability is served on, or names why not. */
export const CHANNELS = ["http", "mcp", "cli", "automation"];
const CHANNEL_NAMES = { http: "HTTP", mcp: "MCP", cli: "the command line", automation: "flows" };
/** The fewest characters a capability's description has: more than a name, enough to say what it answers with. */
export const DESCRIPTION_FLOOR = 80;
/** The fewest characters of a reason for leaving a channel out, or of what an event says happened: a sentence. */
export const REASON_FLOOR = 30;
const EFFECTS = ["none", "write", "external", "destructive"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** Whether a schema says something about a value: its type, its values, a reference or a combination. */
const constrains = (schema) => isObject(schema) && ["type", "enum", "const", "$ref", "oneOf", "anyOf", "allOf", "not"].some((keyword) => keyword in schema);
/** Whether a field's schema says what the field holds: a constraint, or a description of a value that may be anything. */
const fieldSays = (schema) => constrains(schema) || (isObject(schema) && typeof schema.description === "string" && schema.description.trim() !== "");
const typesOf = (schema) => [schema.type].flat().filter((type) => typeof type === "string");

/** What is missing from an object's schema of named fields, such as a capability's input or an event's data. */
function fieldProblems(schema, what) {
  if (!isObject(schema) || schema.type !== "object" || !isObject(schema.properties)) {
    return [`${what} is a JSON Schema of an object that names its fields in properties`];
  }
  return Object.entries(schema.properties).filter(([, field]) => !fieldSays(field))
    .map(([name]) => `${what}'s field ${name} says nothing about its value: give it a type or a description`);
}

/** What is missing from a capability's output schema. */
function outputProblems(schema) {
  if (!constrains(schema)) return ["the output has no schema: say what it answers with"];
  const types = typesOf(schema);
  if (types.includes("object") && !["properties", "additionalProperties", "patternProperties"].some((keyword) => keyword in schema)) {
    return ["the output is an object: name its fields in properties"];
  }
  if (types.includes("array") && !constrains(schema.items)) return ["the output is a list: say what its items are"];
  return [];
}

const validActs = new Ajv().compile(capabilityActsSchema);

/** Every rule one capability's definition breaks, each starting with its id. */
export function capabilityProblems(definition, testing = false) {
  const found = [];
  if (validActs(definition.acts)) {
    found.push(...grantVocabularyProblems(definition.acts), ...actConditionProblems(definition.acts, definition.input), ...actTargetProblems(definition.acts, definition.input));
    for (const { resource } of definition.acts) {
      if (testing !== true && isFixtureGrantResourceKind(resource)) found.push(`${resource} requires a module manifest marked testing`);
    }
  } else found.push(`invalid acts declaration: ${validActs.errors.map(error => error.message).join(", ")}`);
  const { kind, effect, idempotent, openWorld } = definition;
  found.push(...fieldProblems(definition.input, "the input"));
  found.push(...outputProblems(definition.output));
  const description = typeof definition.description === "string" ? definition.description.trim() : "";
  if (description.length < DESCRIPTION_FLOOR) {
    found.push(`the description has ${description.length} characters; it needs at least ${DESCRIPTION_FLOOR}, saying for a model and a person what it does, what it answers with and what it needs`);
  }
  if (!EFFECTS.includes(effect)) found.push(`the effect is one of ${EFFECTS.join(", ")}`);
  else if (kind === "query" && effect !== "none") found.push("a query changes nothing, so its effect is none");
  else if (kind === "command" && effect === "none") found.push("a command changes something, so its effect is write, external or destructive");
  if (typeof idempotent !== "boolean") found.push("idempotent says whether running it twice with the same input does what running it once does");
  else if (kind === "query" && !idempotent) found.push("a query changes nothing, so running it twice is running it once: idempotent is true");
  if (typeof openWorld !== "boolean") found.push("openWorld says whether it reaches beyond the workspace: the Internet, another system, a mailbox kept elsewhere");
  else if (effect === "external" && !openWorld) found.push("an external effect reaches beyond the workspace, so openWorld is true");
  const channels = Array.isArray(definition.channels) ? definition.channels : [];
  const leftOut = isObject(definition.leftOut) ? definition.leftOut : {};
  for (const channel of channels) if (!CHANNELS.includes(channel)) found.push(`${channel} is not a channel: they are ${CHANNELS.join(", ")}`);
  for (const channel of Object.keys(leftOut)) if (!CHANNELS.includes(channel)) found.push(`leftOut names ${channel}, which is not a channel: they are ${CHANNELS.join(", ")}`);
  for (const channel of CHANNELS) {
    const reason = typeof leftOut[channel] === "string" ? leftOut[channel].trim() : undefined;
    if (channels.includes(channel)) {
      if (reason !== undefined) found.push(`it is served on ${CHANNEL_NAMES[channel]} and gives a reason for leaving it out (leftOut.${channel})`);
    } else if (reason === undefined) {
      found.push(`it leaves out ${CHANNEL_NAMES[channel]} without saying why: give the reason in leftOut.${channel}`);
    } else if (reason.length < REASON_FLOOR) {
      found.push(`the reason for leaving out ${CHANNEL_NAMES[channel]} is a sentence of at least ${REASON_FLOOR} characters (leftOut.${channel})`);
    }
  }
  // The command line is made from the HTTP catalog (X2): a command calls its capability over HTTP.
  if (channels.includes("cli") && !channels.includes("http")) found.push("the command line calls capabilities over HTTP, so one served on the command line is served on HTTP too");
  return found.map((problem) => `${definition.id}: ${problem}`);
}

/** Every rule one event's definition breaks, each starting with its type. */
export function eventProblems(definition) {
  const found = fieldProblems(definition.data, "the data");
  if (isObject(definition.data?.properties) && !Object.keys(definition.data.properties).length) {
    found.push("the data names no field: an event refers to what changed, at least by its id");
  }
  if (!Number.isInteger(definition.version) || definition.version < 1) found.push("the version is a whole number from 1");
  const description = typeof definition.description === "string" ? definition.description.trim() : "";
  if (description.length < REASON_FLOOR) found.push(`the description says what happened in at least ${REASON_FLOOR} characters`);
  return found.map((problem) => `${definition.type}: ${problem}`);
}

/** Every rule broken by the workspace administrative privilege catalog (BP57; ROL-BP-001). */
export function privilegeProblems(privileges, capabilities) {
  const found = [];
  const seen = new Map();
  for (const priv of privileges) {
    if (!PRIVILEGE_ID_PATTERN.test(priv.id)) found.push(`${priv.id}: invalid privilege id (must be dotted identifier)`);
    if (seen.has(priv.id)) found.push(`${priv.id}: declared twice (${seen.get(priv.id)} and ${priv.module})`);
    else seen.set(priv.id, priv.module);
    if (!priv.description?.trim()) found.push(`${priv.id}: missing description`);
    if (!Array.isArray(priv.acts) || !priv.acts.length) found.push(`${priv.id}: must declare at least one act`);
    if (!Array.isArray(priv.resourceKinds) || !priv.resourceKinds.length) found.push(`${priv.id}: must declare at least one resourceKind`);
    if (typeof priv.departmentScopable !== "boolean") found.push(`${priv.id}: must declare departmentScopable boolean`);
  }
  for (const role of prebuiltAdminRoles) {
    for (const privId of role.privileges) {
      if (!seen.has(privId)) found.push(`prebuilt role ${role.id}: references unknown privilege ${privId}`);
    }
  }
  for (const capability of capabilities) {
    if (!capability.administrative) continue;
    const covered = privileges.some((priv) => privilegeCoversCapability(priv, capability));
    if (!covered) found.push(`${capability.id}: administrative capability is not covered by any declared privilege in module ${capability.module}`);
  }
  return found;
}

/**
 * Every rule broken by module resource-role mappings (BP57 Step D; Part A.3.4):
 * - Every mapping must name a valid grant resource kind, be unique across modules, and map one or more
 *   app roles onto the four core roles (`viewer`, `commenter`, `editor`, `manager`).
 * - Every resource kind used by any non-testing capability must have a declared mapping in its owning
 *   module's `manifest.resourceRoles` (or `platformResourceRoleMappings` for `workspace.*`).
 */
export function resourceRoleProblems(resourceRoles, capabilities, fixtureCapabilities = new Set()) {
  const found = [];
  const validCoreRoles = new Set(coreRoles);
  const byKind = new Map();
  for (const mapping of resourceRoles) {
    if (!mapping || typeof mapping !== "object") {
      found.push("resourceRoles entry must be an object");
      continue;
    }
    const kind = mapping.resourceKind;
    if (typeof kind !== "string" || !kind.trim()) {
      found.push(`module ${mapping.module ?? "unknown"}: resourceRoles entry is missing resourceKind`);
      continue;
    }
    if (!isGrantResourceKind(kind)) {
      found.push(`module ${mapping.module ?? "unknown"}: resourceKind "${kind}" is not declared in platform/core/src/grant.ts`);
    }
    if (byKind.has(kind)) {
      found.push(`resourceKind "${kind}" is mapped twice (${byKind.get(kind)} and ${mapping.module})`);
    } else {
      byKind.set(kind, mapping.module ?? "unknown");
    }
    if (!Array.isArray(mapping.roles) || mapping.roles.length === 0) {
      found.push(`module ${mapping.module ?? "unknown"}: resourceKind "${kind}" must declare at least one app-to-core role entry`);
      continue;
    }
    const seenRoles = new Set();
    for (const entry of mapping.roles) {
      if (!entry || typeof entry.role !== "string" || !entry.role.trim()) {
        found.push(`module ${mapping.module ?? "unknown"}: resourceKind "${kind}" has a role entry without a role name`);
        continue;
      }
      if (seenRoles.has(entry.role)) {
        found.push(`module ${mapping.module ?? "unknown"}: resourceKind "${kind}" declares role "${entry.role}" twice`);
      }
      seenRoles.add(entry.role);
      if (!validCoreRoles.has(entry.coreRole)) {
        found.push(`module ${mapping.module ?? "unknown"}: resourceKind "${kind}" role "${entry.role}" maps to invalid coreRole "${String(entry.coreRole)}" (expected one of ${coreRoles.join(", ")})`);
      }
    }
  }
  const missingChecked = new Set();
  for (const capability of capabilities) {
    if (fixtureCapabilities.has(capability.id)) continue;
    for (const { resource } of capability.acts ?? []) {
      if (isFixtureGrantResourceKind(resource)) continue;
      if (!byKind.has(resource) && !missingChecked.has(resource)) {
        missingChecked.add(resource);
        const owner = resource.split(".")[0] ?? capability.module;
        found.push(`module ${owner}: resource kind "${resource}" (used by ${capability.id}) lacks a manifest resourceRoles mapping onto core roles (viewer, commenter, editor, manager)`);
      }
    }
  }
  return found;
}

/**
 * Every rule broken by declared module attention kinds (BP62; Part K.3 & K.8):
 * - Every kind must declare a valid `defaultLevel` (`P0`–`P3`), a non-empty `p0Criteria`, and a description.
 * - Every kind with `decision: true` must declare non-empty `defaultActions`.
 * - Kind ids must be unique across modules and prefixed with `<module>.`.
 */
export function attentionKindProblems(attentionKinds, notifyingModules = []) {
  const found = [];
  const validLevels = new Set(attentionLevels);
  const seen = new Map();
  const declaredModules = new Set();
  for (const kind of attentionKinds) {
    if (!kind || typeof kind !== "object") {
      found.push("attentionKinds entry must be an object");
      continue;
    }
    const mod = kind.module ?? "unknown";
    if (mod !== "unknown") declaredModules.add(mod);
    const id = typeof kind.id === "string" ? kind.id.trim() : "";
    if (!id) {
      found.push(`module ${mod}: attention kind is missing id`);
      continue;
    }
    if (mod !== "unknown" && !id.startsWith(`${mod}.`)) {
      found.push(`${id}: attention kind id must start with owning module prefix "${mod}."`);
    }
    if (seen.has(id)) {
      found.push(`${id}: attention kind declared twice (${seen.get(id)} and ${mod})`);
    } else {
      seen.set(id, mod);
    }
    if (!validLevels.has(kind.defaultLevel)) {
      found.push(`${id}: missing or invalid defaultLevel "${String(kind.defaultLevel)}" (expected one of ${attentionLevels.join(", ")})`);
    }
    if (typeof kind.decision !== "boolean") {
      found.push(`${id}: must declare boolean decision flag`);
    } else if (kind.decision) {
      const actions = Array.isArray(kind.defaultActions) ? kind.defaultActions.filter((a) => typeof a === "string" && a.trim().length > 0) : [];
      if (actions.length === 0) {
        found.push(`${id}: decision attention kind must declare non-empty defaultActions`);
      }
    }
    if (typeof kind.p0Criteria !== "string" || !kind.p0Criteria.trim()) {
      found.push(`${id}: must declare written p0Criteria`);
    }
    if (typeof kind.description !== "string" || !kind.description.trim()) {
      found.push(`${id}: must declare description`);
    }
  }
  for (const mod of notifyingModules) {
    if (!declaredModules.has(mod)) {
      found.push(`module ${mod}: declares NOTIFICATIONS dependency but has no manifest attentionKinds (Part K.8)`);
    }
  }
  return found;
}

/** Whether an export is a server module: a manifest and a start. */
const isModule = (value) => isObject(value) && isObject(value.manifest) && typeof value.start === "function";

/**
 * The capabilities and events of a server with every module this copy installs, `extra` besides, and accounts on, as
 * its registry and its events have them once it has started. Needs Node to run TypeScript (--experimental-strip-types).
 */
export async function loadCatalog(extra = [], removeDirectory = removeTestDirectory) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const from = (path) => import(pathToFileURL(join(root, path)).href);
  const [{ readConfig }, { compose, installed, version }, { CAPABILITIES }, { EVENTS }, { PLATFORM_API }, { SERVER_SKILLS }, { CONFIGURATION }, { envName }, { toolVariables }, { NOTIFICATIONS }] = await Promise.all([
    from("platform/server-core/src/config.ts"), from("apps/api/src/server.ts"), from("platform/server-core/src/capabilities.ts"),
    from("platform/server-core/src/events/bus.ts"), from("platform/server-core/src/module.ts"), from("platform/server-core/src/server-skills.ts"),
    from("platform/server-core/src/config/service.ts"), from("platform/core/src/configuration.ts"), from("platform/server-core/src/config/platform.ts"),
    from("platform/server-core/src/notifications.ts"),
  ]);
  let registry;
  let events;
  let skills;
  let settings;
  let privileges = [];
  let resourceRoles = [];
  let attentionKinds = [];
  let notifyingModules = [];
  // Started like any module, it is handed the registry and the events the server built.
  const reader = {
    manifest: { id: "capabilitycheck", version: "0.0.0", platform: PLATFORM_API, requires: [CAPABILITIES, EVENTS, SERVER_SKILLS, CONFIGURATION] },
    start(context, services) {
      registry = services.get(CAPABILITIES);
      events = services.get(EVENTS);
      skills = services.get(SERVER_SKILLS);
      // Each setting with the part that declares it: a module by its manifest, and the platform's own as `workspace`.
      const declaredBy = new Map((context.modules ?? []).flatMap((manifest) => (manifest.configuration ?? []).map((definition) => [definition.key, manifest.id])));
      settings = services.get(CONFIGURATION).definitions().map((definition) => ({ key: definition.key, part: declaredBy.get(definition.key) ?? "workspace", variable: envName(definition) }));
      privileges = [
        ...platformAdminPrivileges.map((priv) => ({ ...priv, module: priv.module ?? "workspace" })),
        ...(context.modules ?? []).flatMap((manifest) => (manifest.privileges ?? []).map((priv) => ({ ...priv, module: priv.module ?? manifest.id }))),
      ];
      resourceRoles = [
        ...platformResourceRoleMappings.map((mapping) => ({ ...mapping, module: "workspace" })),
        ...(context.modules ?? []).flatMap((manifest) => (manifest.resourceRoles ?? []).map((mapping) => ({ ...mapping, module: manifest.id }))),
      ];
      attentionKinds = (context.modules ?? []).flatMap((manifest) => (manifest.attentionKinds ?? []).map((kind) => ({ ...kind, module: manifest.id })));
      notifyingModules = (context.modules ?? [])
        .filter((manifest) => !manifest.testing && manifest.id !== "capabilitycheck")
        .filter((manifest) => [...(manifest.requires ?? []), ...(manifest.optional ?? [])].some((dep) => dep?.key === NOTIFICATIONS.key))
        .map((manifest) => manifest.id);
      return {};
    },
  };
  // The registry keeps definitions, so remember which ones a testing module actually contributed at startup.
  const fixtureCapabilities = new Set();
  const modules = extra.map(module => module.manifest.testing === true ? {
    ...module,
    async start(context, services) {
      const running = await module.start(context, services);
      for (const { definition } of running.capabilities ?? []) fixtureCapabilities.add(definition.id);
      return running;
    },
  } : module);
  const data = mkdtempSync(join(tmpdir(), "workspace-capabilities-"));
  try {
    // Accounts on, so that the capabilities only a workspace with accounts has are read too. Nothing is asked of the
    // issuer while the server starts.
    const server = await compose(readConfig({
      WORKSPACE_DATA: data, WORKSPACE_AUTH: "oidc", WORKSPACE_URL: "http://127.0.0.1:4999", WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9",
      WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off",
      WORKSPACE_TESTING: extra.some(module => module.manifest.testing === true) ? "1" : "0",
    }), [...installed.filter(module => !module.manifest.testing), ...modules, reader]);
    try {
      // The skills are read once every module has started, since each adds its own as it starts.
      await server.app.ready();
      const httpRoutes = extractHttpRoutes(server.app.swagger());
      return {
        capabilities: registry.definitions(), fixtureCapabilities, events: events.definitions(), privileges, resourceRoles, attentionKinds, notifyingModules,
        httpRoutes, skills: skills.all(), settings, variables: [...toolVariables, ...serviceVariables(root)], version,
      };
    } finally {
      await server.close();
    }
  } finally {
    removeDirectory(data);
  }
}

export async function checkCapabilities(extra = [], removeDirectory = removeTestDirectory, parity = false, contracts = false) {
  let exitCode = 0;
  let catalog;
  try {
    catalog = await loadCatalog(extra, (data) => {
      try {
        removeDirectory(data);
      } catch (error) {
        console.error(`Could not remove the capability check's temporary directory ${data}: ${error instanceof Error ? error.message : String(error)}`);
        exitCode = 1;
      }
    });
  } catch (error) {
    // The server refuses to start with a capability that breaks the registry's own rules, and says why.
    console.error(`The server did not start, so its capabilities could not be checked:\n  ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const problems = [
    ...catalog.capabilities.flatMap(definition => capabilityProblems(definition, catalog.fixtureCapabilities.has(definition.id))),
    ...catalog.events.flatMap(eventProblems),
  ];
  if (problems.length) {
    console.error(`${problems.length} rule${problems.length === 1 ? " is" : "s are"} broken by capabilities or events, which programs and agents need described (docs/requirements-agent-friendly.md, AGF-011):\n  ${problems.join("\n  ")}`);
    return 1;
  }
  console.log(`Every capability and event is described for programs: ${catalog.capabilities.length} capabilities, ${catalog.events.length} events.`);
  const brokenPrivileges = privilegeProblems(catalog.privileges, catalog.capabilities);
  if (brokenPrivileges.length) {
    console.error(`${brokenPrivileges.length} privilege catalog rule${brokenPrivileges.length === 1 ? " is" : "s are"} broken (BP57, ROL-BP-001):\n  ${brokenPrivileges.join("\n  ")}`);
    return 1;
  }
  console.log(`Privilege catalog verified: ${catalog.privileges.length} declared privileges cover all ${catalog.capabilities.filter((c) => c.administrative).length} administrative capabilities.`);
  const brokenResourceRoles = resourceRoleProblems(catalog.resourceRoles, catalog.capabilities, catalog.fixtureCapabilities);
  if (brokenResourceRoles.length) {
    console.error(`${brokenResourceRoles.length} resource-role mapping rule${brokenResourceRoles.length === 1 ? " is" : "s are"} broken (BP57 Step D, Part A.3.4):\n  ${brokenResourceRoles.join("\n  ")}`);
    return 1;
  }
  console.log(`Resource-role mappings verified: ${catalog.resourceRoles.length} resource kinds mapped onto core roles.`);
  const brokenAttentionKinds = attentionKindProblems(catalog.attentionKinds ?? [], catalog.notifyingModules ?? []);
  if (brokenAttentionKinds.length) {
    console.error(`${brokenAttentionKinds.length} attention-kind rule${brokenAttentionKinds.length === 1 ? " is" : "s are"} broken (BP62, Part K.8):\n  ${brokenAttentionKinds.join("\n  ")}`);
    return 1;
  }
  console.log(`Attention kinds verified: ${(catalog.attentionKinds ?? []).length} declared attention kinds with default levels and decision actions.`);
  const { problems: broken } = checkSkills(catalog);
  if (broken.length) {
    console.error(`${broken.length} rule${broken.length === 1 ? " is" : "s are"} broken by the skills the server gives agents (scripts/skills.mjs, AGF-018):\n  ${broken.join("\n  ")}`);
    return 1;
  }
  console.log(`Every skill names capabilities and settings there are, and a runbook for administrators names every setting and administrative capability but ${Object.values(EXEMPTIONS).reduce((count, items) => count + Object.keys(items).length, 0)} exempted with their reasons: ${catalog.skills.length} skills, ${catalog.skills.filter((skill) => skill.audience === "administrators").length} of them for administrators.`);
  if (parity) {
    const { checkParity } = await import("./parity.mjs");
    const problems = await checkParity(catalog.capabilities, loadCatalog);
    if (problems.length) {
      console.error(problems.join("\n"));
      return 1;
    }
    console.log("Business Plus parity evidence resolves.");
  }
  if (contracts) {
    const compat = checkCatalogContracts(catalog);
    if (!compat.ok) {
      console.error(`${compat.problems.length} breaking contract change${compat.problems.length === 1 ? "" : "s"} detected (BP45, STB-003):\n  ${compat.problems.join("\n  ")}`);
      return 1;
    }
    const tag = compat.mode === "frozen" ? `frozen release ${compat.release}` : "pre-release mode";
    console.log(`Contracts verified (${tag}): ${Object.keys(compat.snapshot.capabilities).length} capabilities, ${Object.keys(compat.snapshot.events).length} events, ${Object.keys(compat.snapshot.httpRoutes).length} HTTP routes, fingerprint ${compat.fingerprint.slice(0, 12)}.`);
  }
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const extra = [];
  for (const file of process.argv.slice(2).filter(arg => arg !== "--parity" && arg !== "--contracts")) extra.push(...Object.values(await import(pathToFileURL(resolve(file)).href)).filter(isModule));
  process.exitCode = await checkCapabilities(extra, removeTestDirectory, process.argv.includes("--parity"), process.argv.includes("--contracts"));
}
