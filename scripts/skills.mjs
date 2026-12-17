// Checks the skills the server gives agents (AGF-018, X9), as part of `pnpm check` (scripts/capabilities.mjs reads the
// server and calls this). A skill is a SKILL.md a part keeps beside its code and adds to the server's registry
// (platform/server-core/src/server-skills.ts). A skill needs:
//   - a complete frontmatter: its name, which is its folder's, in lower case with hyphens; a description of at most
//     1,024 characters that says what it is for and when to read it; the server version it is written for
//     (`metadata.version: "{{version}}"`); and who it is for (`metadata.audience`: everyone or administrators);
//   - every capability it names, as `capability:<id>` between backticks, to be in the catalog;
//   - every setting it names, as `setting:<key>` between backticks, to be a declared setting, and every `WORKSPACE_`
//     variable it names to be a setting's variable, or one an optional service under services/ documents;
//   - when it is for administrators, the parts of a runbook, each under its heading and none empty, steps that name
//     what an agent calls or sets, and under its Rules the three rules every such skill states: never ask for a
//     secret, ask before what changes sign-in or deletes, restores or moves data, and say what could not be verified.
// Besides, every setting and every administrative capability is named by some runbook for administrators, unless it
// is exempted below with its reason: an administrator's agent would otherwise have nothing to operate it by (X9; the
// owner on 2026-11-26, issue #473). A broken rule fails the check.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The headings a skill for administrators has, in this order: what a runbook for an agent needs. */
export const RUNBOOK_SECTIONS = ["Rules", "Check first", "Steps", "Outside the workspace", "Verify", "When it fails", "Undo"];
/** The rules every skill for administrators states, by the words each starts with. */
export const RUNBOOK_RULES = [
  "**Never ask for a secret, and never repeat one.**",
  "**Ask before anything that changes how people sign in, or deletes, restores or moves data.**",
  "**Say what you could not verify.**",
];
export const AUDIENCES = ["everyone", "administrators"];
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DESCRIPTION_LIMIT = 1024;

const unique = (values) => [...new Set(values)];
/** The capabilities, settings and deployment variables a skill's text names. */
export const namedIn = (text) => ({
  capabilities: unique([...text.matchAll(/`capability:([^`\s]+)`/g)].map((match) => match[1])),
  settings: unique([...text.matchAll(/`setting:([^`\s]+)`/g)].map((match) => match[1])),
  variables: unique([...text.matchAll(/\bWORKSPACE_[A-Z0-9_]*/g)].map((match) => match[0])),
});

/**
 * Every rule one skill breaks, each starting with its part and name. `known` is what the server has: the ids of its
 * capabilities, the keys of its settings, the variables that may be named, and its version.
 */
export function skillProblems(skill, known) {
  const found = [];
  const { name, frontmatter = {}, text = "" } = skill;
  if (!NAME.test(name) || name.length > 64) found.push("its name is lower case letters, digits and single hyphens, at most 64 characters");
  if (frontmatter.name !== name) found.push(`its frontmatter names it ${String(frontmatter.name)}: a skill's name is its folder's`);
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!description) found.push("its frontmatter needs a description: what it is for and when to read it");
  else if (description.length > DESCRIPTION_LIMIT) found.push(`its description has ${description.length} characters; the Agent Skills format takes at most ${DESCRIPTION_LIMIT}`);
  const metadata = frontmatter.metadata !== null && typeof frontmatter.metadata === "object" ? frontmatter.metadata : {};
  if (metadata.version !== known.version) found.push('metadata.version is "{{version}}": a skill is written for the server version it comes with');
  if (!AUDIENCES.includes(metadata.audience)) found.push(`metadata.audience says who it is for: ${AUDIENCES.join(" or ")}`);
  const named = namedIn(text);
  for (const id of named.capabilities) if (!known.capabilities.has(id)) found.push(`it names the capability ${id}, which the catalog does not have`);
  for (const key of named.settings) if (!known.settings.has(key)) found.push(`it names the setting ${key}, which no part declares`);
  for (const variable of named.variables) {
    // A name that ends in an underscore stands for a family of variables: WORKSPACE_S3_ for every setting of the object store.
    const fits = variable.endsWith("_") ? [...known.variables].some((each) => each.startsWith(variable)) : known.variables.has(variable);
    if (!fits) found.push(`it names the variable ${variable}, which is no setting's and which no optional service documents`);
  }
  // A capability or a setting named without its mark is not checked, and is not shown as each way in has it.
  for (const id of unique([...text.matchAll(/`([a-z][a-z0-9]*(?:\.[a-z][a-zA-Z0-9_]*)+)`/g)].map((match) => match[1]))) {
    if (known.capabilities.has(id)) found.push(`it names the capability ${id} without its mark: write \`capability:${id}\``);
    else if (known.settings.has(id)) found.push(`it names the setting ${id} without its mark: write \`setting:${id}\``);
  }
  if (metadata.audience === "administrators") {
    const sections = sectionsOf(text);
    const headings = [...sections.keys()];
    const places = RUNBOOK_SECTIONS.map((section) => headings.indexOf(section));
    const missing = RUNBOOK_SECTIONS.filter((_, index) => places[index] < 0);
    if (missing.length) found.push(`a skill for administrators is a runbook with the sections ${RUNBOOK_SECTIONS.join(", ")}: it lacks ${missing.join(", ")}`);
    else if (places.some((place, index) => index > 0 && place < places[index - 1])) found.push(`its sections come in the order ${RUNBOOK_SECTIONS.join(", ")}`);
    // A heading over nothing is a placeholder, not a runbook: each section says something, and the steps name what
    // an agent calls or sets, so that they can be held against the catalog.
    for (const section of RUNBOOK_SECTIONS) if (sections.has(section) && !sections.get(section).trim()) found.push(`its section ${section} is empty`);
    const steps = namedIn(sections.get("Steps") ?? "");
    if (sections.has("Steps") && sections.get("Steps").trim() && !steps.capabilities.length && !steps.settings.length) {
      found.push("its Steps name no `capability:` and no `setting:`: a runbook's steps are what an agent calls and sets");
    }
    const rules = sections.get("Rules") ?? "";
    for (const rule of RUNBOOK_RULES) if (!rules.includes(rule)) found.push(`a skill for administrators states the rule ${rule} under its Rules`);
  }
  return found.map((problem) => `${skill.part}: skills/${name}: ${problem}`);
}

/** The text under each `## ` heading of a skill, by heading, in their order. */
export function sectionsOf(text) {
  const sections = new Map();
  for (const part of text.split(/^## /m).slice(1)) {
    const end = part.indexOf("\n");
    sections.set((end < 0 ? part : part.slice(0, end)).trim(), end < 0 ? "" : part.slice(end + 1));
  }
  return sections;
}

/**
 * What no runbook for administrators needs to name, by part and item, each with why. Everything else a part declares
 * that an administrator sets, every setting and every administrative capability, is named by some runbook, so that
 * an administrator's agent finds how to operate it (X9; the owner on 2026-11-26, issue #473). Keep a reason true: an
 * item that is named after all, or that no part declares, is refused here.
 */
export const EXEMPTIONS = {
  copilot: {
    "copilot.agentApprovalFlows": "A person's own setting (scope user): the approvals their agent gives for them, chosen in their own settings and never by an administrator.",
  },
  models: {
    "models.voice.language": "A person's own setting (scope user): the language they speak into composers, chosen in their own settings.",
    "models.voice.shortcut": "A person's own setting (scope user): the push-to-talk shortcut for quick voice summon, chosen in their own settings.",
    "models.personal.model": "A person's own setting (scope user): the model they chose for Copilot, within what the organization allows, which admin-models sets.",
  },
  workspace: {
    "workspace.testing": "Only the end-to-end tests set it, to add what they need; a deployment never does, so no runbook may tell an agent to.",
  },
};

/**
 * The settings and administrative capabilities that no runbook for administrators names, by part. A part is a module
 * (by its manifest's id, for its settings; by its capabilities' `module`, for administration) or the platform itself
 * (`workspace`). Only a skill for administrators covers, and only by the marks the check holds against the catalog:
 * `setting:<key>` and `capability:<id>`. A variable named in prose, a skill for everyone and a part's own runbook
 * that names none of its items cover nothing.
 */
export function uncoveredItems(skills, capabilities, settings, exemptions = EXEMPTIONS) {
  const named = { capabilities: new Set(), settings: new Set() };
  for (const skill of skills) {
    if (skill.audience !== "administrators" && skill.frontmatter?.metadata?.audience !== "administrators") continue;
    const names = namedIn(skill.text);
    for (const id of names.capabilities) named.capabilities.add(id);
    for (const key of names.settings) named.settings.add(key);
  }
  const parts = new Map();
  const of = (part) => parts.get(part) ?? parts.set(part, { part, settings: [], capabilities: [] }).get(part);
  const exempt = (part, id) => Object.hasOwn(exemptions[part] ?? {}, id);
  for (const { key, part } of settings) if (!named.settings.has(key) && !exempt(part, key)) of(part).settings.push(key);
  for (const definition of capabilities) {
    if (definition.administrative && !named.capabilities.has(definition.id) && !exempt(definition.module, definition.id)) of(definition.module).capabilities.push(definition.id);
  }
  return [...parts.values()].sort((left, right) => left.part.localeCompare(right.part));
}

/** What is wrong with the list of exemptions: an item no part declares, one a runbook names after all, a missing reason. */
export function exemptionProblems(skills, capabilities, settings, exemptions = EXEMPTIONS) {
  const declared = new Map([...settings.map(({ key, part }) => [key, part]), ...capabilities.filter((definition) => definition.administrative).map(({ id, module }) => [id, module])]);
  const covered = uncoveredItems(skills, capabilities, settings, {});
  const open = new Set(covered.flatMap((entry) => [...entry.settings, ...entry.capabilities]));
  const found = [];
  for (const [part, items] of Object.entries(exemptions)) {
    for (const [id, reason] of Object.entries(items)) {
      if (declared.get(id) !== part) found.push(`${part}: the exemption of ${id} names nothing ${part} declares as a setting or an administrative capability`);
      else if (!open.has(id)) found.push(`${part}: ${id} is exempted and a runbook names it: remove the exemption`);
      if (typeof reason !== "string" || reason.trim().length < 20) found.push(`${part}: the exemption of ${id} says why in a sentence`);
    }
  }
  return found;
}

/** The variables the optional services document for themselves (services/<name>/README.md), which a runbook may name. */
export function serviceVariables(root) {
  const found = new Set();
  let services = [];
  try { services = readdirSync(join(root, "services"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { /* a copy without optional services */ }
  for (const service of services) {
    let text = "";
    try { text = readFileSync(join(root, "services", service, "README.md"), "utf8"); } catch { continue; }
    for (const [variable] of text.matchAll(/\bWORKSPACE_[A-Z0-9_]*[A-Z0-9]/g)) found.add(variable);
  }
  return found;
}

/**
 * Checks every skill of a server against what the server has, and that a runbook for administrators names every
 * setting and administrative capability that is not exempted. Answers the broken rules.
 */
export function checkSkills(server, exemptions = EXEMPTIONS) {
  const known = {
    version: server.version,
    capabilities: new Set(server.capabilities.map((definition) => definition.id)),
    settings: new Set(server.settings.map((setting) => setting.key)),
    variables: new Set([...server.settings.map((setting) => setting.variable), ...server.variables]),
  };
  const problems = server.skills.flatMap((skill) => skillProblems(skill, known));
  for (const entry of uncoveredItems(server.skills, server.capabilities, server.settings, exemptions)) {
    const items = [...entry.settings.map((key) => `setting:${key}`), ...entry.capabilities.map((id) => `capability:${id}`)];
    problems.push(`${entry.part}: no runbook for administrators names ${items.join(", ")}: name each in the runbook that sets it up, or exempt it with its reason in scripts/skills.mjs (EXEMPTIONS)`);
  }
  problems.push(...exemptionProblems(server.skills, server.capabilities, server.settings, exemptions));
  return { problems };
}
