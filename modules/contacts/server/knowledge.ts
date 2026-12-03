import type { Contact } from "@open-workspace/contacts-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import type { AccountAddresses, Memberships } from "@open-workspace/server-core/memberships";
import { peopleAtAddresses, productPage, productPassages, productRead } from "@open-workspace/server-core/knowledge-query";

import type { ContactsRepository } from "./repository.ts";

const type = "contacts.contact";
export function contactKnowledge(registry: CapabilityRegistry, repository: ContactsRepository, verified: AccountAddresses | undefined, members: Memberships): NativeKnowledgeSource {
  async function passages(context: ExecutionContext, contact: Contact) {
    const addressed = await peopleAtAddresses(context.workspace, contact.emails, verified, members);
    return productPassages({ context, type, id: contact.id, revision: String(contact.version), at: await repository.modified(context.workspace, context.actor.id, contact.id),
      places: [{ type: "contacts.list", id: context.actor.id }], href: "#/contacts/" + encodeURIComponent(contact.id), people: [context.actor.id, ...addressed],
      fields: [["name", contact.name.full], ["phonetic", Object.values(contact.name.phonetic ?? {}).join(" ")],
        ["email", contact.emails.join(", ")], ["phone", contact.phones.map(phone => phone.value).join(", ")]] });
  }
  return {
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
          if (current) pageOut.add(await passages(context, current));
        }
        after = page.next;
      } while (after);
      return pageOut.finish();
    },
    async get(context, resource, key) {
      if (resource.workspace !== context.workspace || resource.type !== type) return;
      const row = await productRead<Contact>(registry, context, "contacts.contact.get", { id: resource.id });
      return row && (await passages(context, row)).find(hit => hit.key === key);
    },
  };
}
