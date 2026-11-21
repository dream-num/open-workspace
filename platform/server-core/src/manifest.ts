import { EVENT_TYPE } from "@open-workspace/core/event";
import type { ServerModule } from "./module.ts";

/**
 * What is wrong in the manifests of the modules a server has, loaded or not: a setting or an event outside the
 * module's own name, an event type of the wrong form or declared twice, data that is not described as an object,
 * a planned module that offers services. The server does not start while there is any (EXT-03). What depends on
 * which modules are loaded (missing services, circles) is the host's to check (host.ts).
 */
export function manifestProblems(modules: Pick<ServerModule, "manifest">[]): string[] {
  const problems: string[] = [];
  const types = new Set<string>();
  for (const { manifest } of modules) {
    const own = (name: string) => name.startsWith(`${manifest.id}.`);
    if (!/^[a-z][a-z0-9]*$/.test(manifest.id)) problems.push(`${manifest.id}: a module's id is lower-case letters and digits.`);
    for (const definition of manifest.configuration ?? []) {
      if (!own(definition.key)) problems.push(`${manifest.id} declares the setting ${definition.key}, which does not start with its id.`);
    }
    for (const event of manifest.events ?? []) {
      if (!EVENT_TYPE.test(event.type)) problems.push(`${manifest.id} declares the event ${event.type}, which is not <module>.<noun>.<verb> in lower case.`);
      else if (!own(event.type)) problems.push(`${manifest.id} declares the event ${event.type}, which does not start with its id.`);
      if (!Number.isInteger(event.version) || event.version < 1) problems.push(`${manifest.id}: the event ${event.type} needs a version, a whole number from 1.`);
      if (event.data?.type !== "object") problems.push(`${manifest.id}: the data of the event ${event.type} is described as an object.`);
      if (!event.description?.trim()) problems.push(`${manifest.id}: the event ${event.type} says what happened in its description.`);
      // Only a module's own types can collide: another's name is wrong already.
      if (!own(event.type)) continue;
      if (types.has(event.type)) problems.push(`${manifest.id} declares the event ${event.type} twice.`);
      types.add(event.type);
    }
    if (manifest.state === "planned" && manifest.provides?.length) problems.push(`${manifest.id} is planned and provides services, which nothing would start.`);
  }
  return problems;
}
