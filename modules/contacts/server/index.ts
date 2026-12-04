import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { contactSchema, detailsSchema, identifier, listOf, object, version, type Contact, type ContactChanges } from "@open-workspace/contacts-contracts";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { IDENTITY, LOCAL_USER } from "@open-workspace/server-core/identity";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { ACCOUNT_ADDRESSES, MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { contactKnowledge } from "./knowledge.ts";
import { checkedDetails, invalid, matchingFields, searchContacts, unique } from "./model.ts";
import { CONTACTS_REPOSITORY, type ContactsRepository } from "./repository.ts";
import { readVCards } from "./vcard.ts";

const BOOK = "contacts.list";
function event(verb: string, description: string): EventDefinition {
  return {
    type: "contacts.contact." + verb, version: 1, resource: BOOK, audience: "actor", flowSubjectRead: true, description,
    data: object(verb === "merged" ? { id: identifier, version, removed: identifier } : { id: identifier, version }),
  };
}
const changes = [
  event("created", "A contact was added to your own address book. Read its current details through contacts.contact.get."),
  event("updated", "A contact in your own address book changed. The event carries the id and the saved revision."),
  event("deleted", "A contact was removed from your own address book. No contact details travel in the event."),
  event("merged", "Two contacts in your own address book were combined. The event identifies the surviving contact, removed contact and resulting version."),
];
const acts = (...verbs: string[]) => verbs.map(act => ({ act, resource: BOOK }));
const lookup = object({ id: identifier });
const base = { version: 1, module: "contacts", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false, idempotent: true } as const;
const query = { ...base, kind: "query", effect: "none", requires: { scopes: ["read"] } } as const;
const write = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

function operation(definition: CapabilityDefinition, run: Capability["run"]): Capability {
  const action = definition.kind === "query" ? "read" : definition.effect === "destructive" ? "delete" : "edit";
  return {
    definition,
    resources: (_input, ctx) => [{ resource: { workspace: ctx.workspace, type: BOOK, id: ctx.actor.id }, action }],
    authorizeCaller(ctx) {
      if (ctx.actor.kind !== "person" || ctx.role === "guest") {
        throw new WorkspaceError("forbidden", "A personal address book is available to the workspace member it belongs to.");
      }
    },
    run,
  };
}
async function existing(store: ContactsRepository, ctx: ExecutionContext, id: string, expected?: number) {
  const contact = await store.get(ctx.workspace, ctx.actor.id, id);
  if (!contact) throw new WorkspaceError("not_found", "This contact is not in your address book.");
  if (expected !== undefined && contact.version !== expected) {
    throw new WorkspaceError("conflict", "The contact changed. Read its current details before saving.");
  }
  return contact;
}

function contactCapabilities(repository: ContactsRepository, events: Events): Capability[] {
  const publish = (ctx: ExecutionContext, verb: string, contact: Contact, extra = {}) =>
    events.publish(ctx, "contacts.contact." + verb, { id: contact.id, version: contact.version, ...extra }, { subject: ctx.actor.id });
  async function save(store: ContactsRepository, ctx: ExecutionContext, contact: Contact, verb: string) {
    await store.save(ctx.workspace, ctx.actor.id, contact);
    await publish(ctx, verb, contact);
    return contact;
  }
  return [
    operation({
      ...query, id: "contacts.source.list", acts: acts("read"),
      description: "List the personal address-book provider and its actions, and the vCard input provider and its import operation.",
      input: object({}), output: listOf(object({ id: identifier, operations: listOf(identifier) })),
    }, async () => [
      { id: "personal", operations: ["list", "get", "create", "update", "delete", "duplicates", "merge"] },
      { id: "vcard", operations: ["import"] },
    ]),
    operation({
      ...query, id: "contacts.contact.list", acts: acts("read"),
      description: "Search your personal contacts by name, supplied reading, email or phone. Pass the last contact id to continue the same search.",
      input: object({ query: { type: "string", maxLength: 256 }, after: identifier, limit: { type: "integer", minimum: 1, maximum: 100 } }, []),
      output: object({ contacts: listOf(contactSchema), next: identifier }, ["contacts"]),
    }, async (input, ctx) => searchContacts(await repository.list(ctx.workspace, ctx.actor.id),
      String(input.query ?? ""), ctx.localization?.uiLocale ?? "en-US", input.after as string | undefined, Number(input.limit ?? 50))),
    operation({
      ...query, id: "contacts.contact.get", acts: acts("read"),
      description: "Read one contact from your own address book, including its original sources and version.",
      input: lookup, output: contactSchema,
    }, (input, ctx) => existing(repository, ctx, String(input.id))),
    operation({
      ...write, id: "contacts.contact.create", idempotent: false, acts: acts("create"),
      description: "Create a personal contact. Its name stays in the order given. A contact receives no invitation or workspace access.",
      input: object({ contact: detailsSchema }), output: contactSchema,
    }, (input, ctx) => repository.atomically(async store => {
      const id = randomUUID();
      return save(store, ctx, { ...checkedDetails(input.contact as ContactChanges), id, version: 1, sources: [{ provider: "personal", id }] }, "created");
    })),
    operation({
      ...write, id: "contacts.contact.update", acts: acts("edit"),
      description: "Replace the editable details of your contact at the version you reviewed. Preserve every source reference.",
      input: object({ id: identifier, expectedVersion: version, contact: detailsSchema }), output: contactSchema,
    }, (input, ctx) => repository.atomically(async store => {
      const before = await existing(store, ctx, String(input.id), Number(input.expectedVersion));
      const next = { ...checkedDetails(input.contact as ContactChanges), id: before.id, sources: before.sources, version: before.version };
      if (isDeepStrictEqual(before, next)) return before;
      return save(store, ctx, { ...next, version: before.version + 1 }, "updated");
    })),
    operation({
      ...write, id: "contacts.contact.delete", effect: "destructive", acts: acts("delete"),
      description: "Delete one contact from your own address book at the version you reviewed. Return its identifier after deletion.",
      input: object({ id: identifier, expectedVersion: version }), output: lookup,
    }, (input, ctx) => repository.atomically(async store => {
      const before = await existing(store, ctx, String(input.id), Number(input.expectedVersion));
      await store.remove(ctx.workspace, ctx.actor.id, before.id);
      await publish(ctx, "deleted", { ...before, version: before.version + 1 });
      return { id: before.id };
    })),
    operation({
      ...query, id: "contacts.contact.duplicates", acts: acts("read"),
      description: "Find other contacts in your book with the same name, email or international phone number. Each suggestion includes its matching fields for review.",
      input: lookup, output: listOf(object({ duplicate: contactSchema, reasons: listOf({ enum: ["name", "email", "phone"] }) })),
    }, async (input, ctx) => {
      const origin = await existing(repository, ctx, String(input.id));
      return (await repository.list(ctx.workspace, ctx.actor.id)).filter(other => other.id !== origin.id).flatMap(duplicate => {
        const reasons = matchingFields(origin, duplicate);
        return reasons.length ? [{ duplicate, reasons }] : [];
      });
    }),
    operation({
      ...write, id: "contacts.contact.merge", effect: "destructive", acts: acts("edit", "delete"),
      description: "Confirm that two suggested entries in your own book are one contact. Keep the selected name and birthday, append missing addresses, emails and phones, and preserve all sources.",
      input: object({ keep: identifier, keepVersion: version, duplicate: identifier, duplicateVersion: version }), output: contactSchema,
    }, (input, ctx) => repository.atomically(async store => {
      const keep = await existing(store, ctx, String(input.keep), Number(input.keepVersion));
      const other = await existing(store, ctx, String(input.duplicate), Number(input.duplicateVersion));
      if (keep.id === other.id || !matchingFields(keep, other).length) invalid("Choose two different entries that still match.");
      const details = checkedDetails({
        name: keep.name, birthday: keep.birthday ?? other.birthday, emails: [...keep.emails, ...other.emails],
        phones: [...keep.phones, ...other.phones], addresses: [...keep.addresses, ...other.addresses],
      });
      const merged = { ...details, id: keep.id, version: keep.version + 1,
        sources: unique([...keep.sources, ...other.sources], source => JSON.stringify(source)) };
      await save(store, ctx, merged, "updated");
      await store.remove(ctx.workspace, ctx.actor.id, other.id);
      await publish(ctx, "deleted", { ...other, version: other.version + 1 });
      await publish(ctx, "merged", merged, { removed: other.id });
      return merged;
    })),
    operation({
      ...write, id: "contacts.source.import", acts: acts("import"),
      description: "Import up to 100 UTF-8 vCard 3.0/4.0 contacts into your own book. A known source UID, including one previously merged, is skipped. No outside invitation is made.",
      input: object({ vcard: { type: "string", minLength: 1, maxLength: 262144 } }),
      output: object({ created: { type: "integer" }, existing: { type: "integer" } }),
    }, async (input, ctx) => {
      const parsed = readVCards(String(input.vcard)).map(row => ({ source: row.source, details: checkedDetails(row.details) }));
      return repository.atomically(async store => {
        const contacts = await store.list(ctx.workspace, ctx.actor.id);
        const known = new Set(contacts.flatMap(row => row.sources.filter(s => s.provider === "vcard").map(s => s.id)));
        let created = 0;
        for (const entry of parsed) {
          if (known.has(entry.source)) continue;
          await save(store, ctx, { ...entry.details, id: randomUUID(), version: 1, sources: [{ provider: "vcard", id: entry.source }] }, "created");
          known.add(entry.source);
          created++;
        }
        return { created, existing: parsed.length - created };
      });
    }),
  ];
}

export const contacts: ServerModule = {
  manifest: { id: "contacts", version: "0.1.0", platform: PLATFORM_API, requires: [CONTACTS_REPOSITORY, EVENTS, AUTHORIZATION, MEMBERSHIPS], optional: [ACCOUNT_ADDRESSES, CAPABILITIES, IDENTITY, PASSAGE_SOURCES, DATA_EXPORTERS], events: changes },
  start(_host, services) {
    const memberships = services.get(MEMBERSHIPS), registry = services.find(CAPABILITIES);
    if (registry) services.find(PASSAGE_SOURCES)?.registerQuery("contacts.contact", contactKnowledge(registry, services.get(CONTACTS_REPOSITORY), services.find(ACCOUNT_ADDRESSES), memberships));
    services.get(AUTHORIZATION).register({
      type: BOOK,
      async resolve(workspace, ids, ctx) {
        const id = ctx.actor.id;
        if (ctx.actor.kind !== "person" || !ids.includes(id)) return new Map();
        // Delayed runs and subscription replay have no fresh role in their execution context.
        const local = services.find(IDENTITY)?.methods().some(method => method.kind === "local");
        const membership = local && id === LOCAL_USER ? await memberships.local()
          : (await memberships.of(id)).find(member => member.id === workspace);
        if (membership?.id !== workspace || membership.role === "guest") return new Map();
        return new Map([[id, { owner: id, parents: [] }]]);
      },
    });
    const contactsRepository = services.get(CONTACTS_REPOSITORY);
    services.find(DATA_EXPORTERS)?.register({
      id: "contacts",
      name: "Contacts",
      description: "Personal address book contacts of organization members.",
      moduleId: "contacts",
      async export(request, writer) {
        const owners = request.users ? [...request.users] : (await memberships.memberIds?.(request.workspace)) ?? [];
        const entries = [];
        for (const owner of owners) {
          if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
          const list = await contactsRepository.list(request.workspace, owner);
          for (const contact of list) entries.push({ owner, ...contact });
        }
        writer.addJson("contacts.json", { workspace: request.workspace, count: entries.length, contacts: entries });
      },
    });
    return { capabilities: contactCapabilities(contactsRepository, services.get(EVENTS)) };
  },
};
