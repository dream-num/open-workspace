import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { glossaryCapabilities, glossaryChanged, type GlossaryUpdate } from "@open-workspace/core/glossaries";
import { administers } from "@open-workspace/core/organization";
import { canonicalize } from "@open-workspace/intl/negotiate";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { GlossaryRepository } from "@open-workspace/server-core/glossaries";

export function requireAdministrator(context: ExecutionContext, what = "its translation glossaries") {
  if (!administers(context.role) && !context.scopes.includes("admin")) {
    throw new WorkspaceError("forbidden", `Only an organization administrator can manage ${what}.`);
  }
}

export function manageGlossaries(repository: GlossaryRepository, events: Events): Capability[] {
  return [{
    definition: glossaryCapabilities.get,
    async run(input, context) {
      requireAdministrator(context);
      const result = await repository.get(context.workspace, String(input.id));
      if (!result) throw new WorkspaceError("not_found", "This organization has no glossary with that ID.");
      return result;
    },
  }, {
    definition: glossaryCapabilities.save,
    async run(input, context) {
      requireAdministrator(context);
      const { id, terms, expectedVersion, ...pair } = input as unknown as GlossaryUpdate;
      const from = canonicalize(pair.from);
      const to = canonicalize(pair.to);
      if (!from || !to || from === to) throw new WorkspaceError("invalid_input", "Choose two distinct BCP 47 language tags for the glossary.");
      const sources = new Set<string>();
      for (const { source, target } of terms) {
        const key = source.normalize("NFC");
        if (!source.trim() || !target.trim() || sources.has(key)) throw new WorkspaceError("invalid_input", "Each glossary entry needs a unique source term and a nonempty translation.");
        sources.add(key);
      }
      return repository.atomically(async (store) => {
        const previous = await store.get(context.workspace, id);
        if ((previous?.version ?? 0) !== expectedVersion) throw new WorkspaceError("conflict", "The glossary changed. Read its current version before saving.");
        const glossary = { id, from, to, terms, version: expectedVersion + 1 };
        await store.put(context.workspace, glossary);
        await events.publish(context, glossaryChanged.type, { id, version: glossary.version });
        return glossary;
      });
    },
  }];
}
