import type { CapabilityDefinition } from "@open-workspace/core/capability";

/*
 * Toolsets (AGF-017, decision 0035): an MCP client lists the tools of the toolsets named in the endpoint's address,
 * `/workspace-api/mcp?toolsets=core,mail`, or `all`; without the parameter it lists `core`. A toolset chooses what is
 * listed, never what is allowed: a tool of another toolset is still called, under the same scopes and access, by a
 * client that knows its name.
 *
 * Each tool is in its module's toolset (`drive`, `office`, `automation`…, also by the names people use for them,
 * `files`, `documents`, `flows`), in `admin` when it administers, in the toolsets its capability names, and in `core`
 * when it finds, reads or writes what people work on. Until each module says which of its capabilities are core, the
 * list below says it for the modules built so far and the ones the requirements name.
 */

/** The toolset listed when the address names none. */
export const DEFAULT_TOOLSET = "core";

/** The names people use for a module's toolset. */
export const toolsetAliases: Readonly<Record<string, string>> = { files: "drive", documents: "office", flows: "automation", people: "organization" };

/**
 * The capabilities in `core` whose definitions do not say so themselves: finding, reading and writing files, documents
 * and sheets; following a task; the skills; people, messages, mail, events and to-dos as their modules come. An id
 * ending in `.*` takes every capability under it.
 */
export const coreCapabilities: readonly string[] = [
  "drive.file.*", "drive.folder.create", "office.document.*", "office.sheet.*", "office.doc.*", "office.slide.*",
  "workspace.task.get", "workspace.task.cancel", "workspace.skills.*", "workspace.result.continue",
  "organization.people.*", "knowledge.search", "chat.message.send", "mail.message.search", "calendar.event.list", "todos.item.list",
];

const matches = (pattern: string, id: string) => pattern.endsWith(".*") ? id.startsWith(pattern.slice(0, -1)) : pattern === id;

/** The toolsets a capability's tool is listed in. */
export function toolsetsOf(definition: CapabilityDefinition): Set<string> {
  const sets = new Set<string>([definition.module, ...definition.toolsets ?? []]);
  if (definition.administrative) sets.add("admin");
  if (coreCapabilities.some((pattern) => matches(pattern, definition.id))) sets.add("core");
  return sets;
}

/** Thrown for an address that names a toolset this server does not have. */
export class UnknownToolset extends Error {}

/**
 * The toolsets an address asks for, or `all`. `known` are the modules whose capabilities this server has; a name
 * outside them, the aliases, `core`, `admin` and `all` is refused with the ones there are.
 */
export function chosenToolsets(asked: string | undefined, known: Iterable<string>): Set<string> | "all" {
  const names = (asked ?? DEFAULT_TOOLSET).split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (!names.length) return new Set([DEFAULT_TOOLSET]);
  if (names.includes("all")) return "all";
  const there = new Set(["core", "admin", ...known]);
  const unknown = names.filter((name) => !there.has(toolsetAliases[name] ?? name));
  if (unknown.length) {
    const offered = [...there, ...Object.keys(toolsetAliases).filter((alias) => there.has(toolsetAliases[alias])), "all"].sort();
    throw new UnknownToolset(`This server has no toolset ${unknown.join(", ")}. It has ${offered.join(", ")}.`);
  }
  return new Set(names.map((name) => toolsetAliases[name] ?? name));
}

/** Whether a tool is listed for the toolsets chosen. */
export const listedIn = (definition: CapabilityDefinition, chosen: Set<string> | "all") =>
  chosen === "all" || [...toolsetsOf(definition)].some((set) => chosen.has(set));
