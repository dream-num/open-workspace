import type { Contact } from "@open-workspace/contacts-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { IndexedSource, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import type { AccountAddresses, Memberships } from "@open-workspace/server-core/memberships";
import { needsProductGrant, peopleAtAddresses, productPage, productPassages, productRead, productRevisions, productSnapshot } from "@open-workspace/server-core/knowledge-query";

import type { ContactsRepository } from "./repository.ts";

const type = "contacts.contact", book = "contacts.list";
// A CardDAV client may choose the same UID as a contact in another address book.
const ref = (workspace: string, owner: string, id: string): ResourceRef => ({ workspace, type, id, source: { connection: book, id: owner } });
export function contactKnowledge(registry: CapabilityRegistry, repository: ContactsRepository, verified: AccountAddresses | undefined, members: Memberships,
  enabled: (workspace: string) => Promise<boolean>, authorization: Authorization): IndexedSource {
  async function passages(context: Pick<ExecutionContext, "workspace" | "localization">, contact: Contact, owner: string) {
    const addressed = await peopleAtAddresses(context.workspace, contact.emails, verified, members);
    return productPassages({ context, type, id: contact.id, revision: String(contact.version), at: await repository.modified(context.workspace, owner, contact.id),
      places: [{ type: book, id: owner }], href: "#/contacts/" + encodeURIComponent(contact.id), people: [owner, ...addressed],
      fields: [["name", contact.name.full], ["phonetic", Object.values(contact.name.phonetic ?? {}).join(" ")],
        ["email", contact.emails.join(", ")], ["phone", contact.phones.map(phone => phone.value).join(", ")]] });
  }
  const original: NativeKnowledgeSource = {
    module: "contacts", placeTypes: ["contacts.list"],
    async search(context, input) {
      if (input.place && (input.place.workspace !== context.workspace || input.place.type !== "contacts.list" || input.place.id !== context.actor.id)) return { hits: [] };
      const pageOut = productPage(context, type, input);
      let after: string | undefined;
      do {
        const page = await productRead<{ contacts: Contact[]; next?: string }>(registry, context, "contacts.contact.list", { query: input.query.slice(0, 256), ...(after && { after }), limit: 100 });
        if (!page) break;
        for (const contact of page.contacts) {
          const current = await productRead<Contact>(registry, context, "contacts.contact.get", { id: contact.id });
          if (current) pageOut.add(await passages(context, current, context.actor.id));
        }
        after = page.next;
      } while (after);
      return pageOut.finish();
    },
    async get(context, resource, key) {
      if (resource.workspace !== context.workspace || resource.type !== type) return;
      const row = await productRead<Contact>(registry, context, "contacts.contact.get", { id: resource.id });
      return row && (await passages(context, row, context.actor.id)).find(hit => hit.key === key);
    },
  };
  authorization.registerSearchTokens?.(type, async resource => resource.source?.connection === book
    ? { allow: ["user:" + resource.source.id], labels: [] } : undefined);
  return {
    module: "contacts", private: true, original,
    events: ["created", "updated", "deleted", "purged", "merged"].map(verb => type + "." + verb),
    async affected(event) {
      const { id, removed } = event.data as { id: string; removed?: string };
      const owner = event.subject;
      return owner ? [id, ...(removed ? [removed] : [])].map(key => ref(event.workspace, owner, key)) : [];
    },
    async existing(workspace, after, limit) {
      const [owner, id] = after ? JSON.parse(after) as [string, string] : ["", ""];
      const rows = await repository.listForIndex(workspace, owner, id, limit + 1);
      const last = rows[limit - 1];
      return { resources: rows.slice(0, limit).map(row => ref(workspace, row.owner, row.id)),
        ...(rows.length > limit && { nextCursor: JSON.stringify([last.owner, last.id]) }) };
    },
    async read(resource) {
      if (resource.type !== type || resource.source?.connection !== book) return;
      const owner = resource.source.id;
      const row = await repository.get(resource.workspace, owner, resource.id);
      return row && productSnapshot(resource, await passages(resource, row, owner));
    },
    readableRevisions: productRevisions(type, enabled, async (context, resource, mode) => {
      if (context.actor.kind !== "person" || context.role === "guest" || resource.source?.connection !== book || resource.source.id !== context.actor.id) return;
      await authorization.check(context, { workspace: context.workspace, type: book, id: context.actor.id }, "read");
      const row = await repository.get(context.workspace, context.actor.id, resource.id);
      if (!row || needsProductGrant(context) && !await registry.admitRead("contacts.contact.get", { id: resource.id }, context, mode)) return;
      return String(row.version);
    }),
  };
}
