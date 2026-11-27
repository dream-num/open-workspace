// Checks the skills the server gives agents (AGF-018, X9), as part of `pnpm check` (scripts/capabilities.mjs reads the
// server and calls this). A skill is a SKILL.md a part keeps beside its code and adds to the server's registry
// (platform/server-core/src/server-skills.ts). A skill needs:
//   - a complete frontmatter: its name, which is its folder's, in lower case with hyphens; a description of at most
//     1,024 characters that says what it is for and when to read it; the server version it is written for
//     (`metadata.version: "{{version}}"`); and who it is for (`metadata.audience`: everyone or administrators);
//   - every capability it names, as `capability:<id>` between backticks, to be in the catalog;
//   - every setting it names, as `setting:<key>` between backticks, to be a declared setting, and every `WORKSPACE_`
//     variable it names to be a setting's variable, or one an optional service under services/ documents;
//   - when it is for administrators, the parts of a runbook, each under its heading, and the three rules every such
//     skill states: never ask for a secret, ask before what changes sign-in or deletes, restores or moves data, and
//     say what could not be verified.
// A part that declares settings or administrative capabilities has a runbook for them, its own or another part's that
// names them. A broken rule fails the check, and so does a part with something to configure and no runbook: an
// administrator's agent would have nothing to set it up by (X9; every part had one by 2026-11-27).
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
    const headings = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
    const places = RUNBOOK_SECTIONS.map((section) => headings.indexOf(section));
    const missing = RUNBOOK_SECTIONS.filter((_, index) => places[index] < 0);
    if (missing.length) found.push(`a skill for administrators is a runbook with the sections ${RUNBOOK_SECTIONS.join(", ")}: it lacks ${missing.join(", ")}`);
    else if (places.some((place, index) => index > 0 && place < places[index - 1])) found.push(`its sections come in the order ${RUNBOOK_SECTIONS.join(", ")}`);
    for (const rule of RUNBOOK_RULES) if (!text.includes(rule)) found.push(`a skill for administrators states the rule ${rule}`);
  }
  return found.map((problem) => `${skill.part}: skills/${name}: ${problem}`);
}

/**
 * The parts that have something to configure and ship no skill for it. A part is a module (by its manifest's id, for
 * its settings; by its capabilities' `module`, for administration) or the platform itself (`workspace`). It is
 * covered when it added a skill, or when a skill of another part names one of its settings (by its key, or by the
 * deployment's variable for it) or administrative capabilities, as the skill for signing in names the organization's
 * domains.
 */
export function uncoveredParts(skills, capabilities, settings) {
  const parts = new Map();
  const of = (part) => parts.get(part) ?? parts.set(part, { part, settings: [], capabilities: [] }).get(part);
  for (const { key, part } of settings) of(part).settings.push(key);
  for (const definition of capabilities) if (definition.administrative) of(definition.module).capabilities.push(definition.id);
  const added = new Set(skills.map((skill) => skill.part));
  const named = { capabilities: new Set(), settings: new Set(), variables: new Set() };
  for (const skill of skills) {
    const names = namedIn(skill.text);
    for (const id of names.capabilities) named.capabilities.add(id);
    for (const key of names.settings) named.settings.add(key);
    for (const variable of names.variables) named.variables.add(variable);
  }
  const variableOf = new Map(settings.map((setting) => [setting.key, setting.variable]));
  const settingNamed = (key) => named.settings.has(key) || named.variables.has(variableOf.get(key));
  return [...parts.values()]
    .filter((entry) => !added.has(entry.part) && !entry.settings.some(settingNamed) && !entry.capabilities.some((id) => named.capabilities.has(id)))
    .sort((left, right) => left.part.localeCompare(right.part));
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

/** What a part declares that a runbook would set up, in words: "2 settings, 1 administrative capability". */
const declared = (entry) => [
  ...(entry.settings.length ? [`${entry.settings.length} setting${entry.settings.length === 1 ? "" : "s"}`] : []),
  ...(entry.capabilities.length ? [`${entry.capabilities.length} administrative capabilit${entry.capabilities.length === 1 ? "y" : "ies"}`] : []),
].join(", ");

/**
 * Checks every skill of a server against what the server has, and that every part with something to configure has a
 * runbook for it. Answers the broken rules.
 * `server` is what scripts/capabilities.mjs read: its skills, its capabilities, its settings each with the part that
 * declares it and its variable, the variables besides, and its version.
 */
export function checkSkills(server) {
  const known = {
    version: server.version,
    capabilities: new Set(server.capabilities.map((definition) => definition.id)),
    settings: new Set(server.settings.map((setting) => setting.key)),
    variables: new Set([...server.settings.map((setting) => setting.variable), ...server.variables]),
  };
  const problems = server.skills.flatMap((skill) => skillProblems(skill, known));
  for (const entry of uncoveredParts(server.skills, server.capabilities, server.settings)) {
    problems.push(`${entry.part}: it declares ${declared(entry)} and ships no runbook for them: write skills/<name>/SKILL.md beside its code and add the folder to the server's skills as it starts (SERVER_SKILLS), or name them in the runbook of the part they serve`);
  }
  return { problems };
}
