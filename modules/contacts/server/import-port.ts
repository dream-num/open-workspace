import { randomUUID } from "node:crypto";
import type { Contact, ContactChanges } from "@open-workspace/contacts-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { EXPORT_IMPORT_MAX_CONTACTS_PER_FILE, EXPORT_IMPORT_MAX_VCARD_BYTES } from "@open-workspace/core/export-import";
import type { Events } from "@open-workspace/server-core/events";
import { parseContactsTable } from "@open-workspace/server-core/export-import/contacts-table";
import type { ContactsImportPort, ContactsImportPortResult } from "@open-workspace/server-core/export-import/ports";
import { checkedDetails, fold } from "./model.ts";
import { contactBook, type ContactsRepository } from "./repository.ts";
import { readVCards } from "./vcard.ts";

/*
 * Cross-module Contacts importer port (`CONTACTS_IMPORT_PORT`) for BP53 file-based export importers.
 *
 * Reuses Contacts' validation (`checkedDetails`), vCard parser (`readVCards`), and repository atomicity,
 * while supporting Feishu/DingTalk Chinese+English address-book tables (CSV/XLSX) with OWASP CSV formula
 * neutralization, automatic Department/Group label creation, and idempotent UID/hash/email deduplication.
 */

export interface ContactsImportPortDeps {
  repository: ContactsRepository;
  events: Events;
  now: () => number;
}

async function importNormalizedEntries(
  deps: ContactsImportPortDeps,
  workspace: string,
  targetUserId: string,
  provider: "vcard" | "csv",
  entries: readonly { source: string; details: ContactChanges; labels: readonly string[] }[],
  actorContext: ExecutionContext,
  warnings: string[],
): Promise<ContactsImportPortResult> {
  const { repository, events, now } = deps;
  const isSelf = actorContext.actor.id === targetUserId;
  const targetContext: ExecutionContext = {
    ...actorContext,
    workspace,
    ...(isSelf
      ? { actor: actorContext.actor }
      : {
        role: "member",
        scopes: actorContext.scopes.filter((scope) => scope !== "admin"),
        actor: { id: targetUserId, name: targetUserId, kind: "person" },
      }),
  };

  const validated: { source: string; details: ReturnType<typeof checkedDetails>; labels: readonly string[] }[] = [];
  for (let i = 0; i < entries.length; i++) {
    try {
      validated.push({
        source: entries[i].source,
        details: checkedDetails(entries[i].details),
        labels: entries[i].labels,
      });
    } catch (error) {
      warnings.push(`Skipped contact #${i + 1}: ${error instanceof Error ? error.message : "invalid contact details"}`);
    }
  }

  return repository.atomically(contactBook(workspace, targetUserId), async (store) => {
    const existingContacts = await store.list(workspace, targetUserId);
    const knownSources = new Set(existingContacts.flatMap((row) => row.sources.filter((s) => s.provider === provider).map((s) => s.id)));
    const existingEmails = new Set(existingContacts.flatMap((row) => row.emails.map(fold)));
    const existingLabels = await store.listLabels(workspace, targetUserId);
    const labelByFoldName = new Map(existingLabels.map((l) => [fold(l.name), l]));

    const createdIds: string[] = [];
    let labelsCreated = 0;
    const ts = now();

    for (const entry of validated) {
      if (
        knownSources.has(entry.source)
        || (provider === "csv" && entry.details.emails.length > 0 && entry.details.emails.every((e) => existingEmails.has(fold(e))))
      ) {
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
          await store.saveLabel(workspace, targetUserId, { id: lid, name: clean, createdAt: ts, updatedAt: ts });
          label = { id: lid, name: clean, contactCount: 0, createdAt: ts, updatedAt: ts };
          labelByFoldName.set(key, label);
          labelsCreated++;
          await events.publish(targetContext, "contacts.label.created", { id: lid, name: clean }, { subject: targetUserId });
        }
        if (!assignedLabelIds.includes(label.id)) assignedLabelIds.push(label.id);
      }

      const contact: Contact = {
        ...entry.details,
        ...(assignedLabelIds.length > 0 ? { labelIds: assignedLabelIds } : {}),
        id: randomUUID(),
        version: 1,
        sources: [{ provider, id: entry.source }],
      };
      await store.save(workspace, targetUserId, contact);
      if (assignedLabelIds.length > 0) {
        await store.setContactLabels(workspace, targetUserId, contact.id, assignedLabelIds);
      }
      await events.publish(targetContext, "contacts.contact.created", { id: contact.id, version: contact.version }, { subject: targetUserId });

      knownSources.add(entry.source);
      for (const email of entry.details.emails) existingEmails.add(fold(email));
      createdIds.push(contact.id);
    }

    return {
      total: entries.length,
      imported: createdIds.length,
      skipped: entries.length - createdIds.length,
      createdIds,
      labelsCreated,
      warnings,
    };
  });
}

export function createContactsImportPort(deps: ContactsImportPortDeps): ContactsImportPort {
  return {
    async importVCard(workspace, targetUserId, vcard, actorContext) {
      if (Buffer.byteLength(vcard, "utf8") > EXPORT_IMPORT_MAX_VCARD_BYTES) {
        throw new WorkspaceError("invalid_input", `vCard file exceeds maximum allowed size (${Math.floor(EXPORT_IMPORT_MAX_VCARD_BYTES / (1024 * 1024))} MiB).`);
      }
      const parsed = readVCards(vcard, { maxCards: EXPORT_IMPORT_MAX_CONTACTS_PER_FILE });
      const entries = parsed.map((row) => ({
        source: row.source,
        details: row.details,
        labels: row.categories,
      }));
      return importNormalizedEntries(deps, workspace, targetUserId, "vcard", entries, actorContext, []);
    },
    async importTable(workspace, targetUserId, rows, actorContext) {
      const { entries: tableEntries, warnings } = parseContactsTable(rows, { maxContacts: EXPORT_IMPORT_MAX_CONTACTS_PER_FILE });
      const entries = tableEntries.map((row) => ({
        source: row.source,
        details: {
          name: row.name,
          emails: row.emails,
          phones: row.phones,
          addresses: [],
          ...(row.company ? { company: row.company } : {}),
          ...(row.title ? { title: row.title } : {}),
          ...(row.notes ? { notes: row.notes } : {}),
          ...(row.birthday ? { birthday: row.birthday } : {}),
        } satisfies ContactChanges,
        labels: row.labels,
      }));
      return importNormalizedEntries(deps, workspace, targetUserId, "csv", entries, actorContext, warnings);
    },
  };
}
