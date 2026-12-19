import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  contactExportFormats, contactImportCsvFormats, contactLabelSchema, contactSchema, detailsSchema, identifier,
  listOf, object, otherContactSchema, otherContactSources, sharedExternalContactSchema, sharedExternalDetailsSchema,
  version,
  type Contact, type ContactChanges, type ContactExportFormat, type ContactImportCsvFormat, type ContactLabel,
  type OtherContact, type OtherContactSource, type SharedExternalContact, type SharedExternalContactChanges,
} from "@open-workspace/contacts-contracts";
import {
  ADDRESS_BOOK_RESOLVE_LIMIT, ADDRESS_BOOK_SEARCH_LIMIT, addressBookCardSchema, addressBookEntrySchema,
  addressBookKinds, addressBookSources, contactsSettingKeys,
  type AddressBookCard, type AddressBookEntry, type AddressBookKind, type AddressBookResolveInput,
  type AddressBookResolveResult, type AddressBookSearchInput, type AddressBookSearchResult, type AddressBookSource,
  type DirectoryBrowseResult,
} from "@open-workspace/core/address-book";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import { translateSettings, type ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import { ADDRESS_BOOK, ADDRESS_BOOK_DIRECTORY, type AddressBookDirectoryPort, type AddressBookPort, type InteractionPerson, type InteractionSource } from "@open-workspace/server-core/address-book";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { CONTACTS_IMPORT_PORT } from "@open-workspace/server-core/export-import/ports";
import { createContactsImportPort } from "./import-port.ts";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { IDENTITY, LOCAL_USER } from "@open-workspace/server-core/identity";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { ACCOUNT_ADDRESSES, MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { registerCardDavRoutes } from "./carddav.ts";
import { exportMimeType, MAX_CSV_BYTES, readCsvContacts, writeGoogleCsv, writeOutlookCsv } from "./csv.ts";
import { contactKnowledge } from "./knowledge.ts";
import {
  allDuplicatePairs, checkedDetails, checkedExternalDetails, fold, invalid, matchesContactQuery,
  matchingFields, searchContacts, searchExternalContacts, unique,
} from "./model.ts";
import { contactBook, CONTACTS_REPOSITORY, type ArchivedContact, type ContactsRepository } from "./repository.ts";
import { readVCards, writeVCards } from "./vcard.ts";

const BOOK = "contacts.list";
const EXTERNAL = "contacts.external";
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

const rawSettings: ConfigDefinition[] = [
  {
    key: contactsSettingKeys.autoCaptureOther,
    version: 1,
    type: "boolean",
    default: true,
    scopes: ["organization"],
    effect: "live",
    label: "Auto-save Other contacts",
    description: "Automatically save people members mail, share files with, or invite to calendar events into their Other contacts list.",
  },
  {
    key: contactsSettingKeys.carddavEnabled,
    version: 1,
    type: "boolean",
    default: true,
    scopes: ["organization"],
    effect: "live",
    label: "CardDAV synchronization",
    description: "Allow organization members to synchronize their personal contacts with CardDAV phone and desktop clients.",
  },
];

const contactsSettings = translateSettings(rawSettings, {
  "zh-CN": {
    [contactsSettingKeys.autoCaptureOther]: {
      label: "自动保存“其他联系人”",
      description: "自动将成员发送邮件、共享文件或发送日历邀请的对象保存到其“其他联系人”列表中。",
    },
    [contactsSettingKeys.carddavEnabled]: {
      label: "CardDAV 同步",
      description: "允许组织成员通过 CardDAV 在手机或桌面客户端同步个人联系人。",
    },
  },
});

function contactEvent(verb: string, description: string): EventDefinition {
  return {
    type: "contacts.contact." + verb, version: 1, resource: BOOK, audience: "actor", flowSubjectRead: true, description,
    data: object(verb === "merged" ? { id: identifier, version, removed: identifier } : { id: identifier, version }),
  };
}
function labelEvent(verb: string, description: string): EventDefinition {
  return {
    type: "contacts.label." + verb, version: 1, resource: BOOK, audience: "actor", flowSubjectRead: true, description,
    data: object({ id: identifier, name: { type: "string", maxLength: 100 } }),
  };
}
function otherEvent(verb: string, description: string): EventDefinition {
  return {
    type: "contacts.other." + verb, version: 1, resource: BOOK, audience: "actor", flowSubjectRead: true, description,
    data: object(verb === "promoted" ? { id: identifier, contactId: identifier } : { id: identifier }),
  };
}
function externalEvent(verb: string, description: string): EventDefinition {
  return {
    type: "contacts.external." + verb, version: 1, resource: EXTERNAL, description,
    data: object({ id: identifier, version }),
  };
}

const changes: EventDefinition[] = [
  contactEvent("created", "A contact was added to your own address book. Read its current details through contacts.contact.get."),
  contactEvent("updated", "A contact in your own address book changed. The event carries the id and the saved revision."),
  contactEvent("deleted", "A contact was removed from your own address book. No contact details travel in the event."),
  contactEvent("purged", "An archived contact was permanently removed."),
  contactEvent("dismissed", "A duplicate suggestion for this contact was dismissed."),
  contactEvent("merged", "Two contacts in your own address book were combined. The event identifies the surviving contact, removed contact and resulting version."),
  labelEvent("created", "A personal contact label was created."),
  labelEvent("updated", "A personal contact label was renamed or updated."),
  labelEvent("deleted", "A personal contact label was deleted."),
  otherEvent("recorded", "A person was recorded in your Other contacts list."),
  otherEvent("promoted", "An entry from Other contacts was promoted into your personal contacts."),
  otherEvent("dismissed", "An entry was dismissed from your Other contacts list."),
  externalEvent("created", "An administrator created an organization shared external contact."),
  externalEvent("updated", "An administrator updated an organization shared external contact."),
  externalEvent("deleted", "An administrator deleted an organization shared external contact."),
];

const acts = (...verbs: string[]) => verbs.map(act => ({ act, resource: BOOK }));
const externalActs = (...verbs: string[]) => verbs.map(act => ({ act, resource: EXTERNAL }));
type Reviewed = Pick<Contact, "id" | "version">;
const selection = { type: "array", minItems: 1, items: object({ id: identifier, version }) } as const;
const trashCutoff = (now: number) => now - 30 * 24 * 60 * 60 * 1000;
const pairKey = (a: Contact, b: Contact) => JSON.stringify([a.id, b.id].sort());
const lookup = object({ id: identifier });
const base = { version: 1, module: "contacts", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false, idempotent: true } as const;
const query = { ...base, kind: "query", effect: "none", requires: { scopes: ["read"] } } as const;
const write = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

const isOrgAdmin = (ctx: ExecutionContext) => administers(ctx.role) || ctx.scopes.includes("admin");

function requireMember(ctx: ExecutionContext) {
  if (ctx.actor.kind !== "person" || ctx.role === "guest") {
    throw new WorkspaceError("forbidden", "A personal address book is available to the workspace member it belongs to.");
  }
}

function requireAdmin(ctx: ExecutionContext) {
  if (!isOrgAdmin(ctx)) {
    throw new WorkspaceError("forbidden", "Only organization administrators can manage shared external contacts.");
  }
}

function operation(definition: CapabilityDefinition, run: Capability["run"]): Capability {
  const action = definition.kind === "query" ? "read" : definition.effect === "destructive" ? "delete" : "edit";
  return {
    definition,
    resources: (_input, ctx) => [{ resource: { workspace: ctx.workspace, type: BOOK, id: ctx.actor.id }, action }],
    authorizeCaller: requireMember,
    run,
  };
}

function externalReadOp(definition: CapabilityDefinition, run: Capability["run"]): Capability {
  return {
    definition,
    resources: (_input, ctx) => [{ resource: { workspace: ctx.workspace, type: EXTERNAL, id: ctx.workspace }, action: "read" }],
    authorizeCaller(ctx) {
      if (ctx.role === "guest" || !ctx.role) {
        throw new WorkspaceError("forbidden", "Shared external contacts are available to organization members.");
      }
    },
    run,
  };
}

function externalAdminOp(definition: CapabilityDefinition, run: Capability["run"]): Capability {
  return {
    definition,
    resources: (_input, ctx) => [{ resource: { workspace: ctx.workspace, type: EXTERNAL, id: ctx.workspace }, action: "edit" }],
    authorizeCaller: requireAdmin,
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

async function ensureLabelsExist(store: ContactsRepository, workspace: string, owner: string, labelIds: string[]) {
  if (!labelIds.length) return;
  const existingLabels = new Set((await store.listLabels(workspace, owner)).map(l => l.id));
  for (const id of labelIds) {
    if (!existingLabels.has(id)) {
      throw new WorkspaceError("not_found", `Label "${id}" was not found in your address book.`);
    }
  }
}

/** Unique synthetic key prefix stored in `other_contacts.email` when hiding a personal contact that has no email. */
const HIDDEN_NO_EMAIL_PREFIX = "hidden:";
const publicOtherEmail = (email: string) => email.startsWith(HIDDEN_NO_EMAIL_PREFIX) ? "" : email;

function stripOtherMeta(row: OtherContact & { dismissed?: boolean }): OtherContact {
  return {
    id: row.id,
    email: publicOtherEmail(row.email),
    name: row.name,
    ...(row.phone ? { phone: row.phone } : {}),
    source: row.source,
    interactionCount: row.interactionCount,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
  };
}

function visibleExternalFor(
  contacts: SharedExternalContact[],
  ctx: ExecutionContext,
  allowedDeptIds: Set<string> | undefined,
): SharedExternalContact[] {
  if (isOrgAdmin(ctx)) return contacts;
  // Fail closed when allowedDeptIds is unavailable: department-scoped external contacts remain hidden from non-admins.
  return contacts.filter(c => !c.departmentIds?.length || (allowedDeptIds !== undefined && c.departmentIds.some(deptId => allowedDeptIds.has(deptId))));
}

async function externalScopesFor(ctx: ExecutionContext, dir: AddressBookDirectoryPort | undefined): Promise<Set<string> | undefined> {
  if (isOrgAdmin(ctx)) return undefined;
  return dir ? dir.memberDepartmentScopes(ctx) : new Set<string>();
}

function createAddressBookService(options: {
  repository: ContactsRepository;
  events: Events;
  configuration?: ConfigurationService;
  directory: () => AddressBookDirectoryPort | undefined;
  accountEmails: (workspace: string, userId: string) => Promise<Set<string>>;
  now: () => number;
}): AddressBookPort {
  const { repository, events, configuration, directory, accountEmails, now } = options;

  async function expandLabel(ctx: ExecutionContext, labelId: string) {
    if (ctx.actor.kind !== "person" || ctx.role === "guest") return undefined;
    const label = await repository.getLabel(ctx.workspace, ctx.actor.id, labelId);
    if (!label) return undefined;
    const memberIds = new Set(await repository.listLabelContactIds(ctx.workspace, ctx.actor.id, labelId));
    const contacts = (await repository.list(ctx.workspace, ctx.actor.id)).filter(c => memberIds.has(c.id));
    const emails = unique(contacts.flatMap(c => c.emails), fold);
    const dir = directory();
    const resolved = dir && emails.length ? await dir.membersByEmail(ctx, emails) : new Map();
    const userIds = unique([...resolved.values()].map(m => m.userId), id => id);
    return { label: { id: label.id, name: label.name }, emails, userIds };
  }

  async function search(ctx: ExecutionContext, input: AddressBookSearchInput): Promise<AddressBookSearchResult> {
    const locale = ctx.localization?.uiLocale ?? "en-US";
    const queryText = (input.query ?? "").trim();
    const direct = fold(queryText);
    const limit = Math.min(Math.max(1, input.limit ?? 20), ADDRESS_BOOK_SEARCH_LIMIT);
    const requestedKinds = new Set<AddressBookKind>(input.kinds?.length ? input.kinds : [...addressBookKinds]);
    const requestedSources = new Set<AddressBookSource>(input.sources?.length ? input.sources : [...addressBookSources]);
    const isGuest = ctx.actor.kind !== "person" || ctx.role === "guest";
    const dir = directory();

    const entries: AddressBookEntry[] = [];
    let dirMore = false;

    // 1. Directory members, visible groups, and agents (strictly enforcing BP51 & BP25 visibility).
    const wantDirectory = requestedSources.has("directory") && requestedKinds.has("person");
    const wantGroups = !isGuest && requestedSources.has("group") && requestedKinds.has("group");
    const wantAgents = !isGuest && requestedSources.has("agent") && requestedKinds.has("agent");
    if (dir && (wantDirectory || wantGroups || wantAgents)) {
      const dirResult = await dir.search(ctx, {
        query: queryText,
        includePeople: wantDirectory,
        includeGroups: wantGroups,
        includeAgents: wantAgents,
        among: input.among,
        recent: input.recent,
        limit,
      });
      entries.push(...dirResult.entries);
      dirMore = dirResult.more;
    }

    if (!isGuest) {
      // 2. Personal contacts
      const personalContacts = (requestedSources.has("contact") || requestedSources.has("other") || requestedSources.has("label"))
        ? await repository.list(ctx.workspace, ctx.actor.id)
        : [];
      const labelsList = (requestedSources.has("contact") || requestedSources.has("label"))
        ? await repository.listLabels(ctx.workspace, ctx.actor.id)
        : [];
      const labelMap = new Map(labelsList.map(l => [l.id, l.name]));
      const personalEmails = new Set(personalContacts.flatMap(c => c.emails.map(fold)));

      if (requestedSources.has("contact") && requestedKinds.has("person")) {
        for (const c of personalContacts) {
          if (!matchesContactQuery(c, queryText, locale)) continue;
          const contactLabels = (c.labelIds ?? []).map(id => ({ id, name: labelMap.get(id) ?? "" })).filter(l => l.name);
          entries.push({
            kind: "person",
            source: "contact",
            id: `contact:${c.id}`,
            contactId: c.id,
            name: c.name.full,
            ...(c.emails[0] ? { email: c.emails[0] } : {}),
            ...(c.emails.length ? { emails: c.emails } : {}),
            ...(c.phones[0] ? { phone: c.phones[0].value } : {}),
            ...(c.name.phonetic?.full ? { reading: c.name.phonetic.full } : {}),
            ...(c.title ? { title: c.title } : {}),
            ...(c.company ? { company: c.company } : {}),
            ...(contactLabels.length ? { labels: contactLabels } : {}),
            rank: "contact",
          });
        }
      }

      // 3. Shared external contacts (strictly enforcing departmentIds + BP51 visibility, fail-closed)
      if (requestedSources.has("external") && requestedKinds.has("person")) {
        const allowedDepts = await externalScopesFor(ctx, dir);
        const visibleExternal = visibleExternalFor(await repository.listExternal(ctx.workspace), ctx, allowedDepts);
        for (const c of visibleExternal) {
          if (!matchesContactQuery(c, queryText, locale)) continue;
          entries.push({
            kind: "person",
            source: "external",
            id: `external:${c.id}`,
            contactId: c.id,
            name: c.name.full,
            ...(c.emails[0] ? { email: c.emails[0] } : {}),
            ...(c.emails.length ? { emails: c.emails } : {}),
            ...(c.phones[0] ? { phone: c.phones[0].value } : {}),
            ...(c.name.phonetic?.full ? { reading: c.name.phonetic.full } : {}),
            ...(c.title ? { title: c.title } : {}),
            ...(c.company ? { company: c.company } : {}),
            rank: "external",
          });
        }
      }

      // 4. Other contacts (auto-captured, excluding already-saved personal emails)
      if (requestedSources.has("other") && requestedKinds.has("person")) {
        const others = await repository.listOther(ctx.workspace, ctx.actor.id);
        for (const other of others) {
          const email = publicOtherEmail(other.email);
          if (email && personalEmails.has(fold(email))) continue;
          if (direct && !fold(other.name).includes(direct) && !(email && fold(email).includes(direct)) && !(other.phone && fold(other.phone).includes(direct))) {
            continue;
          }
          entries.push({
            kind: "person",
            source: "other",
            id: `other:${other.id}`,
            contactId: other.id,
            name: other.name || email,
            ...(email ? { email, emails: [email] } : { emails: [] }),
            ...(other.phone ? { phone: other.phone } : {}),
            rank: "other",
          });
        }
      }

      // 5. Personal labels (expandable to memberEmails & memberUserIds)
      if (requestedSources.has("label") && requestedKinds.has("label")) {
        const matchedLabels = labelsList.filter(l => !direct || fold(l.name).includes(direct));
        if (matchedLabels.length) {
          const allLabelEmails = unique(
            personalContacts.filter(c => c.labelIds?.some(id => matchedLabels.some(l => l.id === id))).flatMap(c => c.emails),
            fold,
          );
          const emailToUser = dir && allLabelEmails.length ? await dir.membersByEmail(ctx, allLabelEmails) : new Map();
          for (const label of matchedLabels) {
            const members = personalContacts.filter(c => c.labelIds?.includes(label.id));
            const memberEmails = unique(members.flatMap(c => c.emails), fold);
            const memberUserIds = unique(
              memberEmails.map(e => emailToUser.get(fold(e))?.userId).filter((id): id is string => Boolean(id)),
              id => id,
            );
            entries.push({
              kind: "label",
              source: "label",
              id: `label:${label.id}`,
              contactId: label.id,
              name: label.name,
              memberCount: label.contactCount,
              memberEmails,
              memberUserIds,
              rank: "label",
            });
          }
        }
      }
    }

    const sourceOrder: Record<AddressBookSource, number> = {
      directory: 0,
      contact: 1,
      external: 2,
      other: 3,
      group: 4,
      label: 5,
      agent: 6,
    };
    entries.sort((a, b) => {
      const aPlace = a.rank === "place" ? 0 : a.rank === "recent" ? 1 : 2;
      const bPlace = b.rank === "place" ? 0 : b.rank === "recent" ? 1 : 2;
      if (aPlace !== bPlace) return aPlace - bPlace;
      return sourceOrder[a.source] - sourceOrder[b.source]
        || a.name.localeCompare(b.name, locale)
        || a.id.localeCompare(b.id);
    });

    return {
      results: entries.slice(0, limit),
      more: dirMore || entries.length > limit,
    };
  }

  async function resolve(ctx: ExecutionContext, input: AddressBookResolveInput): Promise<AddressBookResolveResult> {
    const ids = unique((input.ids ?? []).map(s => s.trim()).filter(Boolean), s => s).slice(0, ADDRESS_BOOK_RESOLVE_LIMIT);
    const emails = unique((input.emails ?? []).map(fold).filter(Boolean), s => s).slice(0, ADDRESS_BOOK_RESOLVE_LIMIT);
    const isGuest = ctx.actor.kind !== "person" || ctx.role === "guest";
    const dir = directory();

    const byId = new Map<string, AddressBookCard>();
    const dirIds: string[] = [];
    const contactIds: string[] = [];
    const otherIds: string[] = [];
    const externalIds: string[] = [];
    const labelIds: string[] = [];

    for (const id of ids) {
      if (id.startsWith("contact:")) contactIds.push(id.slice("contact:".length));
      else if (id.startsWith("other:")) otherIds.push(id.slice("other:".length));
      else if (id.startsWith("external:")) externalIds.push(id.slice("external:".length));
      else if (id.startsWith("label:")) labelIds.push(id.slice("label:".length));
      else dirIds.push(id);
    }

    const personalContacts = !isGuest && (contactIds.length || otherIds.length || externalIds.length || emails.length || dirIds.length)
      ? await repository.list(ctx.workspace, ctx.actor.id)
      : [];
    const personalEmailSet = new Set(personalContacts.flatMap(c => c.emails.map(fold)));
    const labelMap = !isGuest && (contactIds.length || labelIds.length || emails.length)
      ? new Map((await repository.listLabels(ctx.workspace, ctx.actor.id)).map(l => [l.id, l.name]))
      : new Map<string, string>();

    const toPersonalCard = (c: Contact): AddressBookCard => ({
      kind: "person",
      source: "contact",
      id: `contact:${c.id}`,
      contactId: c.id,
      name: c.name.full,
      ...(c.emails[0] ? { email: c.emails[0] } : {}),
      ...(c.emails.length ? { emails: c.emails } : {}),
      ...(c.phones[0] ? { phone: c.phones[0].value } : {}),
      ...(c.phones.length ? { phones: c.phones } : {}),
      ...(c.addresses.length ? { addresses: c.addresses } : {}),
      ...(c.name.phonetic?.full ? { reading: c.name.phonetic.full } : {}),
      ...(c.company ? { company: c.company } : {}),
      ...(c.title ? { title: c.title } : {}),
      ...(c.notes ? { notes: c.notes } : {}),
      ...(c.labelIds?.length ? { labels: c.labelIds.map(lid => ({ id: lid, name: labelMap.get(lid) ?? "" })).filter(l => l.name) } : {}),
      inPersonalContacts: true,
    });

    const toExternalCard = (c: SharedExternalContact): AddressBookCard => ({
      kind: "person",
      source: "external",
      id: `external:${c.id}`,
      contactId: c.id,
      name: c.name.full,
      ...(c.emails[0] ? { email: c.emails[0] } : {}),
      ...(c.emails.length ? { emails: c.emails } : {}),
      ...(c.phones[0] ? { phone: c.phones[0].value } : {}),
      ...(c.phones.length ? { phones: c.phones } : {}),
      ...(c.addresses.length ? { addresses: c.addresses } : {}),
      ...(c.name.phonetic?.full ? { reading: c.name.phonetic.full } : {}),
      ...(c.company ? { company: c.company } : {}),
      ...(c.title ? { title: c.title } : {}),
      ...(c.notes ? { notes: c.notes } : {}),
      inPersonalContacts: c.emails.some(e => personalEmailSet.has(fold(e))),
    });

    if (dir && dirIds.length) {
      for (const card of await dir.cards(ctx, dirIds)) {
        byId.set(card.id, {
          ...card,
          ...(card.email && !isGuest ? { inPersonalContacts: personalEmailSet.has(fold(card.email)) } : {}),
        });
      }
    }

    if (!isGuest) {
      const contactById = new Map(personalContacts.map(c => [c.id, c]));
      for (const cid of contactIds) {
        const found = contactById.get(cid);
        if (found) byId.set(`contact:${cid}`, toPersonalCard(found));
      }
      for (const oid of otherIds) {
        const found = await repository.getOther(ctx.workspace, ctx.actor.id, oid);
        if (found && !found.dismissed) {
          byId.set(`other:${oid}`, {
            kind: "person",
            source: "other",
            id: `other:${found.id}`,
            contactId: found.id,
            name: found.name || found.email,
            email: found.email,
            emails: [found.email],
            ...(found.phone ? { phone: found.phone, phones: [{ value: found.phone }] } : {}),
            inPersonalContacts: personalEmailSet.has(fold(found.email)),
          });
        }
      }
      if (externalIds.length) {
        const allowedDepts = await externalScopesFor(ctx, dir);
        const visibleExternal = new Map(visibleExternalFor(await repository.listExternal(ctx.workspace), ctx, allowedDepts).map(c => [c.id, c]));
        for (const eid of externalIds) {
          const found = visibleExternal.get(eid);
          if (found) byId.set(`external:${eid}`, toExternalCard(found));
        }
      }
      for (const lid of labelIds) {
        const expanded = await expandLabel(ctx, lid);
        if (expanded) {
          byId.set(`label:${lid}`, {
            kind: "label",
            source: "label",
            id: `label:${lid}`,
            contactId: lid,
            name: expanded.label.name,
            memberCount: expanded.emails.length,
            memberEmails: expanded.emails,
            memberUserIds: expanded.userIds,
          });
        }
      }
    }

    const ordered: AddressBookCard[] = [];
    for (const id of ids) {
      const card = byId.get(id);
      if (card) ordered.push(card);
    }

    if (emails.length) {
      const seen = new Set(ordered.map(c => c.id));
      const addIfNew = (card: AddressBookCard) => {
        if (!seen.has(card.id)) { seen.add(card.id); ordered.push(card); }
      };
      if (dir) {
        const members = await dir.membersByEmail(ctx, emails);
        const memberIds = [...members.values()].map(m => m.userId);
        if (memberIds.length) {
          for (const card of await dir.cards(ctx, memberIds)) {
            addIfNew({ ...card, ...(card.email && !isGuest ? { inPersonalContacts: personalEmailSet.has(fold(card.email)) } : {}) });
          }
        }
      }
      if (!isGuest) {
        const emailSet = new Set(emails);
        for (const c of personalContacts) {
          if (c.emails.some(e => emailSet.has(fold(e)))) addIfNew(toPersonalCard(c));
        }
        const allowedDepts = await externalScopesFor(ctx, dir);
        for (const c of visibleExternalFor(await repository.listExternal(ctx.workspace), ctx, allowedDepts)) {
          if (c.emails.some(e => emailSet.has(fold(e)))) addIfNew(toExternalCard(c));
        }
        for (const o of await repository.listOther(ctx.workspace, ctx.actor.id)) {
          const email = publicOtherEmail(o.email);
          if (email && emailSet.has(fold(email))) {
            addIfNew({
              kind: "person",
              source: "other",
              id: `other:${o.id}`,
              contactId: o.id,
              name: o.name || email,
              email,
              emails: [email],
              ...(o.phone ? { phone: o.phone, phones: [{ value: o.phone }] } : {}),
              inPersonalContacts: personalEmailSet.has(fold(email)),
            });
          }
        }
      }
    }

    return { entries: ordered };
  }

  async function recordInteraction(ctx: ExecutionContext, input: { people: InteractionPerson[]; source: InteractionSource }) {
    if (ctx.actor.kind !== "person" || ctx.role === "guest" || !input.people.length) return;
    if (configuration) {
      const enabled = await configuration.value<boolean>(contactsSettingKeys.autoCaptureOther, { organization: ctx.workspace });
      if (enabled === false) return;
    }
    const ownEmails = await accountEmails(ctx.workspace, ctx.actor.id);
    const ts = now();
    await repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async (store) => {
      const personal = await store.list(ctx.workspace, ctx.actor.id);
      const byEmail = new Map(personal.flatMap(c => c.emails.map(email => [fold(email), c.id] as const)));
      const seen = new Set<string>();
      for (const person of input.people) {
        const normalized = fold(person.email);
        if (!normalized || normalized.length > 320 || !EMAIL_RE.test(normalized)) continue;
        if (seen.has(normalized) || ownEmails.has(normalized)) continue;
        seen.add(normalized);
        const savedId = byEmail.get(normalized);
        if (savedId) { await store.recordFrequency(ctx.workspace, ctx.actor.id, savedId, 1); continue; }
        const existingOther = await store.getOtherByEmail(ctx.workspace, ctx.actor.id, normalized);
        if (existingOther?.dismissed) continue;
        const displayName = person.name?.trim().slice(0, 256) || normalized;
        const upserted = await store.upsertOther(ctx.workspace, ctx.actor.id, {
          id: randomUUID(),
          email: normalized,
          name: displayName,
          source: input.source,
          now: ts,
        });
        if (upserted.created) {
          await events.publish(ctx, "contacts.other.recorded", { id: upserted.id }, { subject: ctx.actor.id });
        }
      }
    });
  }

  return { search, resolve, expandLabel, recordInteraction };
}

function contactCapabilities(options: {
  repository: ContactsRepository;
  events: Events;
  addressBook: AddressBookPort;
  directory: () => AddressBookDirectoryPort | undefined;
  configuration?: ConfigurationService;
  now: () => number;
}): Capability[] {
  const { repository, events, addressBook, directory, configuration, now } = options;

  const publish = (ctx: ExecutionContext, verb: string, contact: Contact, extra = {}) =>
    events.publish(ctx, "contacts.contact." + verb, { id: contact.id, version: contact.version, ...extra }, { subject: ctx.actor.id });

  const bumpSync = (store: ContactsRepository, ctx: ExecutionContext) => {
    const ts = now();
    return store.bumpSyncCtag(ctx.workspace, ctx.actor.id, `${ts}-${randomUUID().slice(0, 8)}`, ts);
  };

  async function save(store: ContactsRepository, ctx: ExecutionContext, contact: Contact, verb: string, syncLabels = false) {
    await store.save(ctx.workspace, ctx.actor.id, contact);
    if (syncLabels) {
      await store.setContactLabels(ctx.workspace, ctx.actor.id, contact.id, contact.labelIds ?? []);
    }
    await bumpSync(store, ctx);
    await publish(ctx, verb, contact);
    // An edit that left labels alone already has the ordered labels read under this book's lock.
    if (verb === "updated" && !syncLabels) return contact;
    return (await store.get(ctx.workspace, ctx.actor.id, contact.id)) ?? contact;
  }

  async function archive(store: ContactsRepository, ctx: ExecutionContext, contact: Contact, keeperBefore?: Contact, keeperVersion?: number) {
    const deletedAt = now();
    await store.expire(ctx.workspace, ctx.actor.id, trashCutoff(deletedAt));
    await store.archive(ctx.workspace, ctx.actor.id, { contact, deletedAt, reason: keeperBefore ? "merged" : "deleted", keeperBefore, keeperVersion });
    await store.remove(ctx.workspace, ctx.actor.id, contact.id);
    await bumpSync(store, ctx);
    await publish(ctx, "deleted", { ...contact, version: contact.version + 1 });
  }

  async function merge(store: ContactsRepository, ctx: ExecutionContext, keep: Contact, other: Contact) {
    const mergedLabels = unique([...(keep.labelIds ?? []), ...(other.labelIds ?? [])], id => id);
    const details = checkedDetails({
      photo: keep.photo ?? other.photo,
      extraFields: unique([...(keep.extraFields ?? []), ...(other.extraFields ?? [])], field => JSON.stringify(field)),
      starred: keep.starred || other.starred,
      name: keep.name,
      birthday: keep.birthday ?? other.birthday,
      emails: [...keep.emails, ...other.emails],
      phones: [...keep.phones, ...other.phones],
      addresses: [...keep.addresses, ...other.addresses],
      company: keep.company ?? other.company,
      title: keep.title ?? other.title,
      notes: keep.notes && other.notes && keep.notes !== other.notes ? `${keep.notes}\n${other.notes}`.slice(0, 4000) : (keep.notes ?? other.notes),
      ...(mergedLabels.length ? { labelIds: mergedLabels } : {}),
    });
    const merged: Contact = {
      ...details,
      id: keep.id,
      version: keep.version + 1,
      sources: unique([...keep.sources, ...other.sources], source => JSON.stringify(source)),
    };
    const saved = await save(store, ctx, merged, "updated", mergedLabels.length > 0);
    await archive(store, ctx, other, keep, saved.version);

    await publish(ctx, "merged", saved, { removed: other.id });
    return saved;
  }

  async function restore(store: ContactsRepository, ctx: ExecutionContext, snapshot: Contact, nextVersion: number) {
    const valid = new Set((await store.listLabels(ctx.workspace, ctx.actor.id)).map(label => label.id));
    const labelIds = snapshot.labelIds?.filter(id => valid.has(id));
    return save(store, ctx, { ...snapshot, labelIds, version: nextVersion }, "updated", true);
  }

  function reviewed(input: unknown): Reviewed[] {
    const rows = input as Reviewed[];
    if (new Set(rows.map(row => row.id)).size !== rows.length) invalid("Each contact may be selected once.");
    return rows;
  }

  return [
    operation({
      ...query, id: "contacts.source.list", acts: acts("read"),
      description: "List the personal address-book provider and its actions, plus vCard, CSV and CardDAV providers.",
      input: object({}), output: listOf(object({ id: identifier, operations: listOf(identifier) })),
    }, async () => [
      { id: "personal", operations: ["list", "get", "create", "update", "delete", "duplicates", "merge"] },
      { id: "vcard", operations: ["import", "export"] },
      { id: "csv", operations: ["import", "export"] },
      { id: "carddav", operations: ["sync"] },
    ]),

    /* ---- Personal contacts ---- */
    operation({
      ...query, id: "contacts.contact.list", acts: acts("read"),
      description: "Search your personal contacts by name, supplied reading, email, phone, company or label. Pass the last contact id to continue the same search.",
      input: object({
        query: { type: "string", maxLength: 256 },
        labelId: identifier,
        after: identifier,
        limit: { type: "integer", minimum: 1, maximum: 100 },
      }, []),
      output: object({ contacts: listOf(contactSchema), next: identifier, total: { type: "integer", minimum: 0 } }, ["contacts"]),
    }, async (input, ctx) => searchContacts(
      await repository.list(ctx.workspace, ctx.actor.id),
      String(input.query ?? ""),
      ctx.localization?.uiLocale ?? "en-US",
      input.after as string | undefined,
      Number(input.limit ?? 50),
      input.labelId as string | undefined,
    )),

    operation({
      ...query, id: "contacts.contact.get", acts: acts("read"),
      description: "Read one contact from your own address book, including its labels, original sources and version.",
      input: lookup, output: contactSchema,
    }, (input, ctx) => existing(repository, ctx, String(input.id))),

    operation({
      ...write, id: "contacts.contact.create", idempotent: false, acts: acts("create"),
      description: "Create a personal contact. Its name stays in the order given. A contact receives no invitation or workspace access.",
      input: object({ contact: detailsSchema }), output: contactSchema,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const details = checkedDetails(input.contact as ContactChanges);
      if (details.labelIds?.length) await ensureLabelsExist(store, ctx.workspace, ctx.actor.id, details.labelIds);
      const id = randomUUID();
      return save(store, ctx, { ...details, id, version: 1, sources: [{ provider: "personal", id }] }, "created", Boolean(details.labelIds?.length));
    })),

    operation({
      ...write, id: "contacts.batch.create", idempotent: false, acts: acts("create"),
      description: "Create personal contacts from a reviewed list of names and optional details, validating all rows before completing the batch.",
      input: object({ contacts: { type: "array", minItems: 1, maxItems: 500, items: detailsSchema } }),
      output: listOf(contactSchema),
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const rows: Contact[] = [];
      for (const changes of input.contacts as ContactChanges[]) {
        const details = checkedDetails(changes);
        if (details.labelIds?.length) await ensureLabelsExist(store, ctx.workspace, ctx.actor.id, details.labelIds);
        const id = randomUUID();
        rows.push(await save(store, ctx, { ...details, id, version: 1, sources: [{ provider: "personal", id }] }, "created", !!details.labelIds?.length));
      }
      return rows;
    })),

    operation({
      ...write, id: "contacts.contact.update", acts: acts("edit"),
      description: "Replace the editable details of your contact at the version you reviewed. Preserve every source reference.",
      input: object({ id: identifier, expectedVersion: version, contact: detailsSchema }), output: contactSchema,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const before = await existing(store, ctx, String(input.id), Number(input.expectedVersion));
      const rawInput = input.contact as ContactChanges;
      const details = checkedDetails(rawInput);
      const labelsSpecified = rawInput.labelIds !== undefined;
      const effectiveLabels = labelsSpecified ? (details.labelIds ?? []) : (before.labelIds ?? []);
      if (labelsSpecified && effectiveLabels.length) await ensureLabelsExist(store, ctx.workspace, ctx.actor.id, effectiveLabels);
      const next: Contact = {
        ...details,
        ...(rawInput.photo === undefined && before.photo && { photo: before.photo }),
        ...(rawInput.extraFields === undefined && before.extraFields && { extraFields: before.extraFields }),
        ...(rawInput.starred === undefined && before.starred && { starred: true }),
        ...(effectiveLabels.length ? { labelIds: effectiveLabels } : {}),
        id: before.id,
        sources: before.sources,
        version: before.version,
      };
      if (!labelsSpecified && !effectiveLabels.length) delete next.labelIds;
      if (isDeepStrictEqual(before, next)) return before;
      return save(store, ctx, { ...next, version: before.version + 1 }, "updated", labelsSpecified);
    })),

    operation({
      ...write, id: "contacts.contact.delete", effect: "destructive", acts: acts("delete"),
      description: "Delete one contact from your own address book at the version you reviewed. Return its identifier after deletion.",
      input: object({ id: identifier, expectedVersion: version }), output: lookup,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const before = await existing(store, ctx, String(input.id), Number(input.expectedVersion));
      await archive(store, ctx, before);
      return { id: before.id };
    })),

    operation({
      ...write, id: "contacts.contact.hide", effect: "destructive", acts: acts("edit", "delete"),
      description: "Hide one contact from My contacts and move it into Other contacts at the version you reviewed, returning its identifier and the resulting Other contact record.",
      input: object({ id: identifier, expectedVersion: version }),
      output: object({ id: identifier, other: otherContactSchema }, ["id", "other"]),
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const before = await existing(store, ctx, String(input.id), Number(input.expectedVersion));
      const email = before.emails[0] ? fold(before.emails[0]) : "";
      if (email) {
        const prior = await store.getOtherByEmail(ctx.workspace, ctx.actor.id, email);
        if (prior?.dismissed) await store.removeOther(ctx.workspace, ctx.actor.id, prior.id);
      }
      const otherId = randomUUID();
      const upserted = await store.upsertOther(ctx.workspace, ctx.actor.id, {
        id: otherId,
        email: email || `${HIDDEN_NO_EMAIL_PREFIX}${otherId}`,
        name: before.name.full,
        ...(before.phones[0]?.value ? { phone: before.phones[0].value } : {}),
        source: "manual",
        now: now(),
      });
      await store.remove(ctx.workspace, ctx.actor.id, before.id);
      await bumpSync(store, ctx);
      await publish(ctx, "deleted", { ...before, version: before.version + 1 });
      if (upserted.created) await events.publish(ctx, "contacts.other.recorded", { id: upserted.id }, { subject: ctx.actor.id });
      return { id: before.id, other: stripOtherMeta(upserted) };
    })),

    operation({
      ...query, id: "contacts.contact.duplicates", acts: acts("read"),
      description: "Find other contacts in your book with the same name, email or international phone number. Each suggestion includes its matching fields for review.",
      input: lookup, output: listOf(object({ duplicate: contactSchema, reasons: listOf({ enum: ["name", "email", "phone"] }) })),
    }, async (input, ctx) => {
      const origin = await existing(repository, ctx, String(input.id));
      const ignored = new Set(await repository.dismissedPairs(ctx.workspace, ctx.actor.id));
      return (await repository.list(ctx.workspace, ctx.actor.id)).filter(other => other.id !== origin.id && !ignored.has(pairKey(origin, other))).flatMap(duplicate => {
        const reasons = matchingFields(origin, duplicate);
        return reasons.length ? [{ duplicate, reasons }] : [];
      });
    }),

    operation({
      ...query, id: "contacts.contact.duplicates.all", acts: acts("read"),
      description: "List all suggested duplicate contact pairs across your personal address book for Merge & Fix review.",
      input: object({}),
      output: object({
        pairs: listOf(object({
          primary: contactSchema,
          duplicate: contactSchema,
          reasons: listOf({ enum: ["name", "email", "phone"] }),
        })),
      }),
    }, async (_input, ctx) => {
      const ignored = new Set(await repository.dismissedPairs(ctx.workspace, ctx.actor.id));
      const pairs = allDuplicatePairs((await repository.list(ctx.workspace, ctx.actor.id)).map(({ photo: _photo, ...row }) => row), ctx.localization?.uiLocale ?? "en-US");
      return { pairs: pairs.filter(pair => !ignored.has(pairKey(pair.primary, pair.duplicate))) };
    }),

    operation({
      ...write, id: "contacts.contact.merge", effect: "destructive", acts: acts("edit", "delete"),
      description: "Confirm that two suggested entries in your own book are one contact. Keep the selected name and birthday, append missing addresses, emails, phones and labels, and preserve all sources.",
      input: object({ keep: identifier, keepVersion: version, duplicate: identifier, duplicateVersion: version }), output: contactSchema,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const keep = await existing(store, ctx, String(input.keep), Number(input.keepVersion));
      const other = await existing(store, ctx, String(input.duplicate), Number(input.duplicateVersion));
      if (keep.id === other.id || !matchingFields(keep, other).length) invalid("Choose two different entries that still match.");
      return merge(store, ctx, keep, other);
    })),

    operation({
      ...query, id: "contacts.trash.list", acts: acts("read"),
      description: "List contacts removed from your personal address book during the last 30 days, with their deletion dates and reasons.",
      input: object({}), output: listOf(object({ contact: contactSchema, deletedAt: { type: "integer" }, reason: { enum: ["deleted", "merged"] } })),
    }, async (_input, ctx) => {
      const rows = await repository.archived(ctx.workspace, ctx.actor.id, trashCutoff(now()));
      return rows.map(({ contact, deletedAt, reason }) => ({ contact, deletedAt, reason }));
    }),

    operation({
      ...write, id: "contacts.contact.trash", effect: "destructive", acts: acts("delete"),
      description: "Move the selected versions of your personal contacts to Trash together and return their identifiers for recovery.",
      input: object({ contacts: selection }), output: object({ ids: listOf(identifier) }),
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const rows = reviewed(input.contacts);
      for (const row of rows) await archive(store, ctx, await existing(store, ctx, row.id, row.version));
      return { ids: rows.map(row => row.id) };
    })),

    operation({
      ...write, id: "contacts.trash.change", effect: "destructive", acts: acts("edit", "delete"),
      description: "Recover or permanently delete selected trash entries. Undo also restores a merge survivor if its version is unchanged.",
      input: object({ contacts: selection, action: { enum: ["recover", "undo", "purge"] } }), output: object({ ids: listOf(identifier) }),
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const cutoff = trashCutoff(now());
      await store.expire(ctx.workspace, ctx.actor.id, cutoff);
      const available = new Map((await store.archived(ctx.workspace, ctx.actor.id, cutoff)).map(row => [row.contact.id, row]));
      const rows = reviewed(input.contacts).map(ref => {
        const entry = available.get(ref.id);
        if (!entry || entry.contact.version !== ref.version) throw new WorkspaceError("conflict", "This trash entry is no longer available.");
        return entry;
      });
      if (input.action === "undo") {
        const groups = new Map<string, ArchivedContact[]>();
        for (const row of rows) if (row.keeperBefore) {
          const group = groups.get(row.keeperBefore.id) ?? [];
          group.push(row); groups.set(row.keeperBefore.id, group);
        }
        for (const [id, group] of groups) {
          group.sort((a, b) => a.keeperVersion! - b.keeperVersion!);
          const latest = await existing(store, ctx, id, group.at(-1)!.keeperVersion);
          if (group.some((row, i) => i > 0 && row.keeperBefore!.version !== group[i - 1].keeperVersion)) invalid("Undo contiguous merges together.");
          await restore(store, ctx, group[0].keeperBefore!, latest.version + 1);
        }
      }
      for (const row of rows) {
        if (input.action !== "purge") {
          if (await store.get(ctx.workspace, ctx.actor.id, row.contact.id)) throw new WorkspaceError("conflict", "The identifier is already in use.");
          await restore(store, ctx, row.contact, row.contact.version + 2);
        } else await publish(ctx, "purged", row.contact);
        await store.forget(ctx.workspace, ctx.actor.id, row.contact.id);
      }
      return { ids: rows.map(row => row.contact.id) };
    })),

    operation({
      ...write, id: "contacts.duplicates.dismiss", acts: acts("edit"),
      description: "Dismiss a duplicate suggestion for two reviewed contacts in your address book without changing either record.",
      input: object({ contacts: { ...selection, minItems: 2, maxItems: 2 } }), output: lookup,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const [first, second] = reviewed(input.contacts);
      const a = await existing(store, ctx, first.id, first.version);
      const b = await existing(store, ctx, second.id, second.version);
      await store.dismissPair(ctx.workspace, ctx.actor.id, pairKey(a, b));
      await publish(ctx, "dismissed", a);
      return { id: a.id };
    })),

    operation({
      ...write, id: "contacts.contact.combine", effect: "destructive", acts: acts("edit", "delete"),
      description: "Merge reviewed groups atomically. In each group the first contact survives. Pass the removed entries to contacts.trash.change to undo.",
      input: object({ groups: { type: "array", minItems: 1, items: { ...selection, minItems: 2 } } }),
      output: object({ contacts: listOf(contactSchema) }),
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const groups = input.groups as Reviewed[][];
      reviewed(groups.flat());
      const contacts: Contact[] = [];
      for (const [first, ...others] of groups) {
        let keep = await existing(store, ctx, first.id, first.version);
        for (const row of others) keep = await merge(store, ctx, keep, await existing(store, ctx, row.id, row.version));
        contacts.push(keep);
      }
      return { contacts };
    })),

    /* ---- Import / Export (vCard & Google/Outlook CSV) ---- */
    operation({
      ...write, id: "contacts.source.import", acts: acts("import"),
      description: "Import up to 100 UTF-8 vCard 3.0/4.0 contacts into your own book. A known source UID, including one previously merged, is skipped. No outside invitation is made.",
      input: object({ vcard: { type: "string", minLength: 1, maxLength: 262144 } }),
      output: object({ created: { type: "integer" }, existing: { type: "integer" } }),
    }, async (input, ctx) => {
      const parsed = readVCards(String(input.vcard)).map(row => ({ source: row.source, details: checkedDetails(row.details) }));
      return repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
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

    operation({
      ...write, id: "contacts.csv.import", acts: acts("import"),
      description: "Import up to 500 contacts from a Google Contacts CSV or Outlook CSV file (max 512 KiB). Automatically detects format, creates missing labels referenced in Group Membership or Categories, and skips duplicates by source hash.",
      input: object({
        csv: { type: "string", minLength: 1, maxLength: MAX_CSV_BYTES },
        format: { enum: [...contactImportCsvFormats] },
      }, ["csv"]),
      output: object({
        format: { enum: ["google_csv", "outlook_csv"] },
        created: { type: "integer", minimum: 0 },
        existing: { type: "integer", minimum: 0 },
        labelsCreated: { type: "integer", minimum: 0 },
      }),
    }, async (input, ctx) => {
      const { detected, entries } = readCsvContacts(String(input.csv), (input.format as ContactImportCsvFormat | undefined) ?? "auto");
      const validated = entries.map(row => ({ source: row.source, details: checkedDetails(row.details), labels: row.labels }));
      return repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
        const contacts = await store.list(ctx.workspace, ctx.actor.id);
        const known = new Set(contacts.flatMap(row => row.sources.filter(s => s.provider === "csv").map(s => s.id)));
        const existingEmails = new Set(contacts.flatMap(row => row.emails.map(fold)));
        const existingLabels = await store.listLabels(ctx.workspace, ctx.actor.id);
        const labelByFoldName = new Map(existingLabels.map(l => [fold(l.name), l]));
        let created = 0;
        let labelsCreated = 0;
        const ts = now();

        for (const entry of validated) {
          if (known.has(entry.source) || (entry.details.emails.length > 0 && entry.details.emails.every(e => existingEmails.has(fold(e))))) {
            continue;
          }
          const assignedLabelIds: string[] = [];
          for (const rawLabel of entry.labels) {
            const clean = rawLabel.trim().slice(0, 100);
            if (!clean) continue;
            const key = fold(clean);
            let label = labelByFoldName.get(key);
            if (!label) {
              const lid = randomUUID();
              await store.saveLabel(ctx.workspace, ctx.actor.id, { id: lid, name: clean, createdAt: ts, updatedAt: ts });
              label = { id: lid, name: clean, contactCount: 0, createdAt: ts, updatedAt: ts };
              labelByFoldName.set(key, label);
              labelsCreated++;
              await events.publish(ctx, "contacts.label.created", { id: lid, name: clean }, { subject: ctx.actor.id });
            }
            if (!assignedLabelIds.includes(label.id)) assignedLabelIds.push(label.id);
          }
          const contact: Contact = {
            ...entry.details,
            ...(assignedLabelIds.length ? { labelIds: assignedLabelIds } : {}),
            id: randomUUID(),
            version: 1,
            sources: [{ provider: "csv", id: entry.source }],
          };
          await save(store, ctx, contact, "created", assignedLabelIds.length > 0);
          known.add(entry.source);
          for (const e of entry.details.emails) existingEmails.add(fold(e));
          created++;
        }
        return { format: detected, created, existing: validated.length - created, labelsCreated };
      });
    }),

    operation({
      ...query, id: "contacts.source.export", acts: acts("read"),
      description: "Export contacts as Google CSV, Outlook CSV (with formula-injection neutralization), or RFC 6350 vCard 4.0 (.vcf). Filter by scope: all personal contacts, one label, selected contact ids, or visible shared external contacts.",
      input: object({
        format: { enum: [...contactExportFormats] },
        scope: { enum: ["all", "label", "selected", "external"] },
        labelId: identifier,
        ids: listOf(identifier),
      }, ["format"]),
      output: object({
        format: { enum: [...contactExportFormats] },
        mimeType: { type: "string" },
        filename: { type: "string" },
        count: { type: "integer", minimum: 0 },
        content: { type: "string" },
      }),
    }, async (input, ctx) => {
      const format = String(input.format) as ContactExportFormat;
      const scope = String(input.scope ?? "all") as "all" | "label" | "selected" | "external";
      const locale = ctx.localization?.uiLocale ?? "en-US";
      let list: (Contact | SharedExternalContact)[] = [];
      let labelNames: Map<string, string> | undefined;

      if (scope === "external") {
        const dir = directory();
        const allowedDepts = await externalScopesFor(ctx, dir);
        list = visibleExternalFor(await repository.listExternal(ctx.workspace), ctx, allowedDepts);
      } else {
        const allPersonal = await repository.list(ctx.workspace, ctx.actor.id);
        const labels = await repository.listLabels(ctx.workspace, ctx.actor.id);
        labelNames = new Map(labels.map(l => [l.id, l.name]));
        if (scope === "label") {
          const labelId = String(input.labelId ?? "");
          if (!labelId || !labelNames.has(labelId)) throw new WorkspaceError("not_found", "Label not found.");
          list = allPersonal.filter(c => c.labelIds?.includes(labelId));
        } else if (scope === "selected") {
          const wanted = new Set(Array.isArray(input.ids) ? input.ids.map(String) : []);
          list = allPersonal.filter(c => wanted.has(c.id));
        } else {
          list = allPersonal;
        }
      }
      list.sort((a, b) => a.name.full.localeCompare(b.name.full, locale) || a.id.localeCompare(b.id));
      const content = format === "vcard"
        ? writeVCards(list, labelNames)
        : format === "outlook_csv"
          ? writeOutlookCsv(list, labelNames)
          : writeGoogleCsv(list, labelNames);
      const { mimeType, extension } = exportMimeType(format);
      return {
        format,
        mimeType,
        filename: `contacts-${scope}.${extension}`,
        count: list.length,
        content,
      };
    }),

    /* ---- Contact labels ---- */
    operation({
      ...query, id: "contacts.label.list", acts: acts("read"),
      description: "List all personal contact labels in your address book with their contact counts.",
      input: object({}),
      output: object({ labels: listOf(contactLabelSchema) }),
    }, async (_input, ctx) => ({ labels: await repository.listLabels(ctx.workspace, ctx.actor.id) })),

    operation({
      ...write, id: "contacts.label.create", idempotent: false, acts: acts("create"),
      description: "Create a personal contact label for grouping contacts and sending or sharing to the label.",
      input: object({ name: { type: "string", minLength: 1, maxLength: 100 }, color: { type: "string", maxLength: 32 } }, ["name"]),
      output: contactLabelSchema,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const name = String(input.name ?? "").trim();
      if (!name || name.length > 100) invalid("Give the label a name between 1 and 100 characters.");
      const color = input.color ? String(input.color).trim().slice(0, 32) : undefined;
      const existingLabels = await store.listLabels(ctx.workspace, ctx.actor.id);
      if (existingLabels.some(l => fold(l.name) === fold(name))) {
        throw new WorkspaceError("conflict", `A label named "${name}" already exists.`);
      }
      const id = randomUUID();
      const ts = now();
      await store.saveLabel(ctx.workspace, ctx.actor.id, { id, name, ...(color ? { color } : {}), createdAt: ts, updatedAt: ts });
      await events.publish(ctx, "contacts.label.created", { id, name }, { subject: ctx.actor.id });
      return (await store.getLabel(ctx.workspace, ctx.actor.id, id))!;
    })),

    operation({
      ...write, id: "contacts.label.update", acts: acts("edit"),
      description: "Rename or recolor one personal contact label in your address book by id, returning the updated label with its current contact count.",
      input: object({ id: identifier, name: { type: "string", minLength: 1, maxLength: 100 }, color: { type: "string", maxLength: 32 } }, ["id", "name"]),
      output: contactLabelSchema,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const id = String(input.id);
      const before = await store.getLabel(ctx.workspace, ctx.actor.id, id);
      if (!before) throw new WorkspaceError("not_found", "Label not found.");
      const name = String(input.name ?? "").trim();
      if (!name || name.length > 100) invalid("Give the label a name between 1 and 100 characters.");
      const allLabels = await store.listLabels(ctx.workspace, ctx.actor.id);
      if (allLabels.some(l => l.id !== id && fold(l.name) === fold(name))) {
        throw new WorkspaceError("conflict", `A label named "${name}" already exists.`);
      }
      const color = input.color !== undefined ? (String(input.color).trim().slice(0, 32) || undefined) : before.color;
      await store.saveLabel(ctx.workspace, ctx.actor.id, { id, name, ...(color ? { color } : {}), createdAt: before.createdAt, updatedAt: now() });
      await events.publish(ctx, "contacts.label.updated", { id, name }, { subject: ctx.actor.id });
      return (await store.getLabel(ctx.workspace, ctx.actor.id, id))!;
    })),

    operation({
      ...write, id: "contacts.label.delete", effect: "destructive", acts: acts("delete"),
      description: "Delete a personal contact label. Contacts assigned to the label are kept in your address book.",
      input: lookup, output: lookup,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const id = String(input.id);
      const before = await store.getLabel(ctx.workspace, ctx.actor.id, id);
      if (!before) throw new WorkspaceError("not_found", "Label not found.");
      await store.removeLabel(ctx.workspace, ctx.actor.id, id);
      await events.publish(ctx, "contacts.label.deleted", { id: before.id, name: before.name }, { subject: ctx.actor.id });
      return { id: before.id };
    })),

    operation({
      ...write, id: "contacts.label.assign", acts: acts("edit"),
      description: "Add or remove personal contacts from one of your contact labels by passing labelId with add and remove contact id lists, returning the updated label.",
      input: object({
        labelId: identifier,
        add: listOf(identifier),
        remove: listOf(identifier),
      }, ["labelId"]),
      output: contactLabelSchema,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const labelId = String(input.labelId);
      const label = await store.getLabel(ctx.workspace, ctx.actor.id, labelId);
      if (!label) throw new WorkspaceError("not_found", "Label not found.");
      const addIds = unique((Array.isArray(input.add) ? input.add : []).map(String), id => id);
      const removeIds = unique((Array.isArray(input.remove) ? input.remove : []).map(String), id => id);
      for (const cid of addIds) {
        const contact = await store.get(ctx.workspace, ctx.actor.id, cid);
        if (!contact) throw new WorkspaceError("not_found", `Contact "${cid}" was not found in your address book.`);
      }
      await store.assignLabelMembers(ctx.workspace, ctx.actor.id, labelId, addIds, removeIds);
      for (const id of new Set([...addIds, ...removeIds])) {
        const row = await store.get(ctx.workspace, ctx.actor.id, id);
        if (row) await save(store, ctx, { ...row, version: row.version + 1 }, "updated");
      }
      await bumpSync(store, ctx);
      await events.publish(ctx, "contacts.label.updated", { id: label.id, name: label.name }, { subject: ctx.actor.id });
      return (await store.getLabel(ctx.workspace, ctx.actor.id, labelId))!;
    })),

    operation({
      ...query, id: "contacts.label.resolve", acts: acts("read"),
      description: "Resolve a personal contact label into its member emails and matching workspace member user IDs for emailing, sharing or inviting.",
      input: lookup,
      output: object({
        label: object({ id: identifier, name: { type: "string" } }),
        emails: listOf({ type: "string" }),
        userIds: listOf(identifier),
      }),
    }, async (input, ctx) => {
      const resolved = await addressBook.expandLabel(ctx, String(input.id));
      if (!resolved) throw new WorkspaceError("not_found", "Label not found.");
      return resolved;
    }),

    /* ---- Other contacts (auto-captured interactions) ---- */
    operation({
      ...query, id: "contacts.frequent.list", acts: acts("read"),
      description: "List frequently contacted people, defaulting to your personal contacts ranked by captured interactions and favorites alongside unsaved people, optionally filtering by name, email, phone, job title or company.",
      input: object({ query: { type: "string", maxLength: 256 } }, []),
      output: listOf(object({
        id: identifier,
        name: identifier,
        email: { type: "string" },
        saved: { type: "boolean" },
        phone: { type: "string" },
        company: { type: "string" },
        title: { type: "string" },
        labelIds: listOf(identifier),
        starred: { type: "boolean" },
        photo: { type: "string" },
      }, ["id", "name", "email", "saved"])),
    }, async (input, ctx) => {
      const locale = ctx.localization?.uiLocale ?? "en-US";
      const counts = new Map((await repository.frequencies(ctx.workspace, ctx.actor.id)).map(row => [row.id, row.count]));
      const personal = await repository.list(ctx.workspace, ctx.actor.id);
      const emails = new Set(personal.flatMap(c => c.emails.map(fold)));
      type FrequentRow = {
        id: string;
        name: string;
        email: string;
        saved: boolean;
        phone?: string;
        company?: string;
        title?: string;
        labelIds?: string[];
        starred?: boolean;
        photo?: string;
        count: number;
        starRank: number;
      };
      // Default to My Contacts entries even before mail or chat interactions are captured; rank active and starred people first.
      const saved: FrequentRow[] = personal.map(row => ({
        id: row.id,
        name: row.name.full,
        email: row.emails[0] ?? "",
        saved: true,
        ...(row.phones[0]?.value ? { phone: row.phones[0].value } : {}),
        ...(row.company ? { company: row.company } : {}),
        ...(row.title ? { title: row.title } : {}),
        ...(row.labelIds?.length ? { labelIds: row.labelIds } : {}),
        ...(row.starred ? { starred: true } : {}),
        ...(row.photo ? { photo: row.photo } : {}),
        count: counts.get(row.id) ?? 0,
        starRank: row.starred ? 1 : 0,
      }));
      const other: FrequentRow[] = (await repository.listOther(ctx.workspace, ctx.actor.id))
        .filter(row => {
          const email = publicOtherEmail(row.email);
          return !email || !emails.has(fold(email));
        })
        .map(row => {
          const email = publicOtherEmail(row.email);
          return {
            id: row.id,
            name: row.name || email,
            email,
            saved: false,
            ...(row.phone ? { phone: row.phone } : {}),
            count: row.interactionCount,
            starRank: 0,
          };
        });
      const text = fold(String(input.query ?? ""));
      return [...saved, ...other]
        .filter(row => !text || fold([row.name, row.email, row.phone ?? "", row.title ?? "", row.company ?? ""].join(" ")).includes(text))
        .sort((a, b) => b.count - a.count || b.starRank - a.starRank || a.name.localeCompare(b.name, locale) || a.id.localeCompare(b.id))
        .map(({ count: _count, starRank: _starRank, ...row }) => row);
    }),

    operation({
      ...query, id: "contacts.other.list", acts: acts("read"),
      description: "List people automatically recorded in your Other contacts from Mail, Drive, Calendar or Chat interactions.",
      input: object({ query: { type: "string", maxLength: 256 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, []),
      output: object({ contacts: listOf(otherContactSchema), autoCaptureEnabled: { type: "boolean" } }),
    }, async (input, ctx) => {
      const direct = fold(String(input.query ?? ""));
      const limit = Number(input.limit ?? 50);
      const all = await repository.listOther(ctx.workspace, ctx.actor.id);
      const filtered = all.filter(o => {
        const email = publicOtherEmail(o.email);
        return !direct || fold(o.name).includes(direct) || (email && fold(email).includes(direct)) || (o.phone && fold(o.phone).includes(direct));
      });
      const autoCaptureEnabled = configuration
        ? (await configuration.value<boolean>(contactsSettingKeys.autoCaptureOther, { organization: ctx.workspace })) !== false
        : true;
      return { contacts: filtered.slice(0, limit).map(stripOtherMeta), autoCaptureEnabled };
    }),

    operation({
      ...write, id: "contacts.other.record", acts: acts("create"),
      description: "Record an interacted person in your Other contacts list if not already saved as a personal contact and auto-capture is enabled.",
      input: object({
        email: { type: "string", minLength: 1, maxLength: 320 },
        name: { type: "string", maxLength: 256 },
        source: { enum: [...otherContactSources] },
      }, ["email"]),
      output: object({ recorded: { type: "boolean" }, contact: otherContactSchema }, ["recorded"]),
    }, async (input, ctx) => {
      const email = fold(String(input.email ?? ""));
      if (!email || !EMAIL_RE.test(email)) invalid("Provide a valid email address.");
      const source = (input.source as OtherContactSource | undefined) ?? "manual";
      if (source !== "manual" && configuration) {
        const enabled = await configuration.value<boolean>(contactsSettingKeys.autoCaptureOther, { organization: ctx.workspace });
        if (enabled === false) return { recorded: false };
      }
      return repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
        const personal = await store.list(ctx.workspace, ctx.actor.id);
        const saved = personal.find(c => c.emails.some(e => fold(e) === email));
        if (saved) { await store.recordFrequency(ctx.workspace, ctx.actor.id, saved.id, 1); return { recorded: false }; }
        const existingOther = await store.getOtherByEmail(ctx.workspace, ctx.actor.id, email);
        if (existingOther?.dismissed) return { recorded: false };
        const upserted = await store.upsertOther(ctx.workspace, ctx.actor.id, {
          id: randomUUID(),
          email,
          name: String(input.name ?? "").trim().slice(0, 256) || email,
          source,
          now: now(),
        });
        if (upserted.created) await events.publish(ctx, "contacts.other.recorded", { id: upserted.id }, { subject: ctx.actor.id });
        return { recorded: true, contact: stripOtherMeta(upserted) };
      });
    }),

    operation({
      ...write, id: "contacts.other.promote", acts: acts("create", "delete"),
      description: "Promote an entry from Other contacts into your personal contacts with one click.",
      input: lookup,
      output: contactSchema,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const other = await store.getOther(ctx.workspace, ctx.actor.id, String(input.id));
      if (!other || other.dismissed) throw new WorkspaceError("not_found", "Other contact not found.");
      const email = publicOtherEmail(other.email);
      const details = checkedDetails({
        name: { full: other.name || email },
        emails: email && EMAIL_RE.test(email) ? [email] : [],
        ...(other.phone ? { phones: [{ value: other.phone }] } : {}),
      });
      const id = randomUUID();
      const created = await save(store, ctx, { ...details, id, version: 1, sources: [{ provider: "other", id: other.id }] }, "created");
      await store.recordFrequency(ctx.workspace, ctx.actor.id, created.id, other.interactionCount);
      await store.removeOther(ctx.workspace, ctx.actor.id, other.id);
      await events.publish(ctx, "contacts.other.promoted", { id: other.id, contactId: created.id }, { subject: ctx.actor.id });
      return created;
    })),

    operation({
      ...write, id: "contacts.other.dismiss", effect: "destructive", acts: acts("delete"),
      description: "Dismiss an auto-captured entry from your Other contacts list by id so it is hidden from suggestions and future auto-capture, returning its id.",
      input: lookup, output: lookup,
    }, (input, ctx) => repository.atomically(contactBook(ctx.workspace, ctx.actor.id), async store => {
      const id = String(input.id);
      const changed = await store.dismissOther(ctx.workspace, ctx.actor.id, id);
      if (!changed) throw new WorkspaceError("not_found", "Other contact not found.");
      await events.publish(ctx, "contacts.other.dismissed", { id }, { subject: ctx.actor.id });
      return { id };
    })),

    /* ---- Organization shared external contacts ---- */
    externalReadOp({
      ...query, id: "contacts.external.list", acts: externalActs("read"),
      description: "List administrator-managed shared external contacts visible in your organization (respecting department visibility scopes).",
      input: object({ query: { type: "string", maxLength: 256 }, after: identifier, limit: { type: "integer", minimum: 1, maximum: 100 } }, []),
      output: object({ contacts: listOf(sharedExternalContactSchema), next: identifier }, ["contacts"]),
    }, async (input, ctx) => {
      const dir = directory();
      const allowedDepts = await externalScopesFor(ctx, dir);
      const visible = visibleExternalFor(await repository.listExternal(ctx.workspace), ctx, allowedDepts);
      return searchExternalContacts(
        visible,
        String(input.query ?? ""),
        ctx.localization?.uiLocale ?? "en-US",
        input.after as string | undefined,
        Number(input.limit ?? 50),
      );
    }),

    externalReadOp({
      ...query, id: "contacts.external.get", acts: externalActs("read"),
      description: "Read one administrator-managed shared external contact from your organization by id, enforcing department visibility rules and returning its full details.",
      input: lookup, output: sharedExternalContactSchema,
    }, async (input, ctx) => {
      const found = await repository.getExternal(ctx.workspace, String(input.id));
      if (!found) throw new WorkspaceError("not_found", "Shared external contact not found.");
      const dir = directory();
      const allowedDepts = await externalScopesFor(ctx, dir);
      if (!visibleExternalFor([found], ctx, allowedDepts).length) {
        throw new WorkspaceError("not_found", "Shared external contact not found.");
      }
      return found;
    }),

    externalAdminOp({
      ...write, id: "contacts.external.import", idempotent: false,
      channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
      acts: externalActs("create"),
      description: "Preview or import up to 500 shared external contacts from Google or Outlook CSV. Preview is the default. Commit only after confirming the audience and counts. Existing addresses and repeated entries are skipped.",
      input: object({
        csv: { type: "string", minLength: 1, maxLength: MAX_CSV_BYTES },
        departmentIds: { type: "array", maxItems: 32, items: identifier },
        commit: { type: "boolean" },
      }, ["csv"]),
      output: object({
        created: { type: "integer" }, existing: { type: "integer" }, pending: { type: "integer" },
        sample: listOf(object({ name: { type: "string" }, email: { type: "string" } })),
      }),
    }, async (input, ctx) => {
      const { entries } = readCsvContacts(String(input.csv));
      if (!entries.length) throw new WorkspaceError("invalid_input", "No contact rows were recognized.");
      const contacts = entries.map(entry => checkedExternalDetails({ ...entry.details, departmentIds: input.departmentIds as string[] | undefined }));
      return repository.atomically(async store => {
        const seen = new Set<string>();
        const keys = (item: typeof contacts[number]) => [
          ...item.emails.map(email => "email:" + fold(email)),
          JSON.stringify([fold(item.name.full), item.emails.map(fold).sort(), item.phones.map(phone => phone.value).sort(), item.company]),
        ];
        for (const contact of await store.listExternal(ctx.workspace)) {
          for (const key of keys(contact)) seen.add(key);
        }
        const fresh = contacts.filter(contact => {
          const identity = keys(contact);
          if (identity.some(key => seen.has(key))) return false;
          for (const key of identity) seen.add(key);
          return true;
        });
        if (input.commit === true) {
          const ts = now();
          for (const details of fresh) {
            const id = randomUUID();
            await store.saveExternal(ctx.workspace, { ...details, id, version: 1, createdBy: ctx.actor.id, createdAt: ts, updatedAt: ts });
            await events.publish(ctx, "contacts.external.created", { id, version: 1 }, { subject: ctx.workspace });
          }
        }
        return {
          created: input.commit ? fresh.length : 0, existing: contacts.length - fresh.length, pending: input.commit ? 0 : fresh.length,
          sample: fresh.slice(0, 5).map(item => ({ name: item.name.full, email: item.emails[0] ?? "" })),
        };
      });
    }),

    externalAdminOp({
      ...write, id: "contacts.external.create", idempotent: false,
      channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
      acts: externalActs("create"),
      description: "Create an organization-wide shared external contact (administrators only). Optionally scope visibility to specific department IDs.",
      input: object({ contact: sharedExternalDetailsSchema }),
      output: sharedExternalContactSchema,
    }, (input, ctx) => repository.atomically(async store => {
      const details = checkedExternalDetails(input.contact as SharedExternalContactChanges);
      const ts = now();
      const contact: SharedExternalContact = {
        ...details,
        id: randomUUID(),
        version: 1,
        createdBy: ctx.actor.id,
        createdAt: ts,
        updatedAt: ts,
      };
      await store.saveExternal(ctx.workspace, contact);
      await events.publish(ctx, "contacts.external.created", { id: contact.id, version: contact.version }, { subject: ctx.workspace });
      return contact;
    })),

    externalAdminOp({
      ...write, id: "contacts.external.update",
      channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
      acts: externalActs("edit"),
      description: "Update an organization shared external contact at the version reviewed (administrators only).",
      input: object({ id: identifier, expectedVersion: version, contact: sharedExternalDetailsSchema }),
      output: sharedExternalContactSchema,
    }, (input, ctx) => repository.atomically(async store => {
      const before = await store.getExternal(ctx.workspace, String(input.id));
      if (!before) throw new WorkspaceError("not_found", "Shared external contact not found.");
      if (before.version !== Number(input.expectedVersion)) {
        throw new WorkspaceError("conflict", "This shared external contact changed. Read its current details before saving.");
      }
      const details = checkedExternalDetails(input.contact as SharedExternalContactChanges);
      const next: SharedExternalContact = {
        ...details,
        id: before.id,
        version: before.version + 1,
        createdBy: before.createdBy,
        createdAt: before.createdAt,
        updatedAt: now(),
      };
      await store.saveExternal(ctx.workspace, next);
      await events.publish(ctx, "contacts.external.updated", { id: next.id, version: next.version }, { subject: ctx.workspace });
      return next;
    })),

    externalAdminOp({
      ...write, id: "contacts.external.delete", effect: "destructive",
      channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
      acts: externalActs("delete"),
      description: "Delete an organization shared external contact at the version reviewed (administrators only).",
      input: object({ id: identifier, expectedVersion: version }),
      output: lookup,
    }, (input, ctx) => repository.atomically(async store => {
      const before = await store.getExternal(ctx.workspace, String(input.id));
      if (!before) throw new WorkspaceError("not_found", "Shared external contact not found.");
      if (before.version !== Number(input.expectedVersion)) {
        throw new WorkspaceError("conflict", "This shared external contact changed. Read its current details before deleting.");
      }
      await store.removeExternal(ctx.workspace, before.id);
      await events.publish(ctx, "contacts.external.deleted", { id: before.id, version: before.version + 1 }, { subject: ctx.workspace });
      return { id: before.id };
    })),

    /* ---- Unified Address Book & Browsable Directory ---- */
    {
      definition: {
        ...query, id: "contacts.addressbook.search",
        acts: [{ act: "read", resource: BOOK }],
        description: "Unified people and contact autocomplete across organization directory (respecting BP51 directory visibility), visible groups (respecting BP25 discoverability), agents, personal contacts, Other contacts, shared external contacts and personal labels.",
        input: object({
          query: { type: "string", maxLength: 200 },
          sources: listOf({ enum: [...addressBookSources] }),
          kinds: listOf({ enum: [...addressBookKinds] }),
          among: { type: "array", items: identifier, maxItems: 500 },
          recent: { type: "array", items: identifier, maxItems: 50 },
          limit: { type: "integer", minimum: 1, maximum: ADDRESS_BOOK_SEARCH_LIMIT },
        }, []),
        output: object({ results: listOf(addressBookEntrySchema), more: { type: "boolean" } }),
      },
      resources: (_input, ctx) => ctx.actor.kind === "person" && ctx.role !== "guest"
        ? [{ resource: { workspace: ctx.workspace, type: BOOK, id: ctx.actor.id }, action: "read" }]
        : [],
      run: (input, ctx) => addressBook.search(ctx, input as AddressBookSearchInput),
    },

    {
      definition: {
        ...query, id: "contacts.addressbook.resolve",
        acts: [{ act: "read", resource: BOOK }],
        description: "Resolve directory user/group/agent IDs, personal/other/external contact IDs, label IDs or email addresses into rich person/contact hover cards under the caller's visibility rules.",
        input: object({
          ids: { type: "array", items: identifier, maxItems: ADDRESS_BOOK_RESOLVE_LIMIT },
          emails: { type: "array", items: { type: "string", maxLength: 320 }, maxItems: ADDRESS_BOOK_RESOLVE_LIMIT },
        }, []),
        output: object({ entries: listOf(addressBookCardSchema) }),
      },
      resources: (_input, ctx) => ctx.actor.kind === "person" && ctx.role !== "guest"
        ? [{ resource: { workspace: ctx.workspace, type: BOOK, id: ctx.actor.id }, action: "read" }]
        : [],
      run: (input, ctx) => addressBook.resolve(ctx, input as AddressBookResolveInput),
    },

    {
      definition: {
        ...query, id: "contacts.directory.list",
        acts: [{ act: "read", resource: "organization.directory" }],
        description: "Browse the read-only organization directory filtered by name, visible department or visible group, strictly enforcing BP51 department directory visibility and BP25 group visibility.",
        input: object({
          query: { type: "string", maxLength: 200 },
          departmentId: identifier,
          includeDescendants: { type: "boolean" },
          groupId: identifier,
          after: identifier,
          limit: { type: "integer", minimum: 1, maximum: 100 },
        }, []),
        output: object({
          entries: listOf(addressBookEntrySchema),
          departments: listOf(object({ id: identifier, name: { type: "string" }, displayPath: { type: "string" } })),
          groups: listOf(object({ id: identifier, name: { type: "string" }, email: { type: "string" }, memberCount: { type: "integer", minimum: 0 } }, ["id", "name", "memberCount"])),
          directoryRestricted: { type: "boolean" },
          next: identifier,
        }, ["entries", "departments", "groups", "directoryRestricted"]),
      },
      authorizeCaller(ctx) {
        if (ctx.role === "guest" || !ctx.role) {
          throw new WorkspaceError("forbidden", "Guests do not browse the organization directory.");
        }
      },
      async run(input, ctx): Promise<DirectoryBrowseResult> {
        const dir = directory();
        if (!dir) return { entries: [], departments: [], groups: [], directoryRestricted: false };
        return dir.browse(ctx, {
          query: input.query as string | undefined,
          departmentId: input.departmentId as string | undefined,
          includeDescendants: typeof input.includeDescendants === "boolean" ? input.includeDescendants : undefined,
          groupId: input.groupId as string | undefined,
          after: input.after as string | undefined,
          limit: input.limit !== undefined ? Number(input.limit) : undefined,
        });
      },
    },
  ];
}

export const contacts: ServerModule = {
  manifest: {
    id: "contacts",
    version: "0.1.0",
    platform: PLATFORM_API,
    requires: [CONTACTS_REPOSITORY, EVENTS, AUTHORIZATION, MEMBERSHIPS],
    optional: [ACCOUNT_ADDRESSES, ADDRESS_BOOK_DIRECTORY, CAPABILITIES, CONFIGURATION, IDENTITY, PASSAGE_SOURCES, DATA_EXPORTERS, SERVER_SKILLS],
    provides: [ADDRESS_BOOK, CONTACTS_IMPORT_PORT],
    configuration: contactsSettings,
    events: changes,
    privileges: [
      {
        id: "contacts.external.manage",
        name: "Shared external contacts",
        description: "Creates, edits, and deletes organization-wide shared external directory contacts.",
        acts: ["create", "edit", "delete"],
        resourceKinds: ["contacts.external"],
        settingPrefixes: ["contacts."],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "contacts.list", label: "Contact list", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "contacts.contact", label: "Personal contact", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "contacts.external", label: "Shared external contact", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
  },
  start(host, services) {
    services.find(SERVER_SKILLS)?.add("contacts", new URL("../skills/", import.meta.url));
    const memberships = services.get(MEMBERSHIPS);
    const registry = services.find(CAPABILITIES);
    const configuration = services.find(CONFIGURATION);
    const contactsRepository = services.get(CONTACTS_REPOSITORY);
    const events = services.get(EVENTS);
    const accountAddresses = services.find(ACCOUNT_ADDRESSES);
    const now = host.now ?? Date.now;

    if (registry) {
      services.find(PASSAGE_SOURCES)?.register("contacts.contact", contactKnowledge(registry, contactsRepository, accountAddresses, memberships,
        workspace => host.isOn(workspace, { fresh: true }), services.get(AUTHORIZATION)));
    }

    const resolveMemberWorkspace = async (workspace: string, ctx: ExecutionContext) => {
      const id = ctx.actor.id;
      const local = services.find(IDENTITY)?.methods().some(method => method.kind === "local");
      const membership = local && id === LOCAL_USER ? await memberships.local()
        : (await memberships.of(id)).find(member => member.id === workspace);
      return membership?.id === workspace ? membership : undefined;
    };

    services.get(AUTHORIZATION).register({
      type: BOOK,
      async resolve(workspace, ids, ctx) {
        const id = ctx.actor.id;
        if (ctx.actor.kind !== "person" || !ids.includes(id)) return new Map();
        const membership = await resolveMemberWorkspace(workspace, ctx);
        if (!membership || membership.role === "guest") return new Map();
        return new Map([[id, { owner: id, parents: [] }]]);
      },
    });

    services.get(AUTHORIZATION).register({
      type: EXTERNAL,
      async resolve(workspace, ids, ctx) {
        if (!ids.includes(workspace)) return new Map();
        const membership = await resolveMemberWorkspace(workspace, ctx);
        if (!membership || membership.role === "guest") return new Map();
        return new Map([[workspace, { owner: ctx.actor.id, parents: [] }]]);
      },
    });

    const addressBook = createAddressBookService({
      repository: contactsRepository,
      events,
      configuration,
      directory: () => services.find(ADDRESS_BOOK_DIRECTORY),
      accountEmails: async (workspace, userId) => {
        const result = new Set<string>();
        const dir = services.find(ADDRESS_BOOK_DIRECTORY);
        const byId = dir ? await dir.membersById(workspace, [userId]) : undefined;
        const memberEmail = byId?.get(userId)?.email;
        if (memberEmail) result.add(fold(memberEmail));
        return result;
      },
      now,
    });
    services.provide(ADDRESS_BOOK, addressBook);
    services.provide(CONTACTS_IMPORT_PORT, createContactsImportPort({ repository: contactsRepository, events, now }));

    // Mount RFC 6352 CardDAV endpoints on Fastify.
    registerCardDavRoutes({ host, repository: contactsRepository, events, configuration, now });

    services.find(DATA_EXPORTERS)?.register({
      id: "contacts",
      name: "Contacts",
      description: "Personal address book contacts, labels, Other contacts and organization shared external contacts.",
      moduleId: "contacts",
      async export(request, writer) {
        const owners = request.users ? [...request.users] : (await memberships.memberIds?.(request.workspace)) ?? [];
        const entries = [];
        const labels = [];
        const others = [];
        for (const owner of owners) {
          if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
          const list = await contactsRepository.list(request.workspace, owner);
          for (const contact of list) entries.push({ owner, ...contact });
          const ownerLabels = await contactsRepository.listLabels(request.workspace, owner);
          for (const label of ownerLabels) labels.push({ owner, ...label });
          const ownerOther = await contactsRepository.listOther(request.workspace, owner);
          for (const other of ownerOther) others.push({ owner, ...stripOtherMeta(other) });
        }
        const sharedExternal = await contactsRepository.listExternal(request.workspace);
        writer.addJson("contacts.json", {
          workspace: request.workspace,
          count: entries.length,
          contacts: entries,
          labels,
          otherContacts: others,
          sharedExternalContacts: sharedExternal,
        });
      },
    });

    const sweep = () => { void contactsRepository.sweepTrash(trashCutoff(now())).catch(() => undefined); };
    const timer = host.config.worker !== "off" ? setInterval(sweep, 60 * 60_000) : undefined;
    if (timer) { timer.unref(); sweep(); }
    return {
      close() { if (timer) clearInterval(timer); },
      capabilities: contactCapabilities({
        repository: contactsRepository,
        events,
        addressBook,
        directory: () => services.find(ADDRESS_BOOK_DIRECTORY),
        configuration,
        now,
      }),
    };
  },
};
