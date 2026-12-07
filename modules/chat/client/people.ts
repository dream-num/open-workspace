import type { ChatPerson } from "@open-workspace/chat-contracts";
import { chatPolicySettingKeys } from "@open-workspace/chat-contracts/settings";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { recentPeople, searchAddressBook, searchPeople } from "@open-workspace/client-core/people/directory";
import type { PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { fromDirectoryEntry, type AddressBookSource } from "@open-workspace/core/address-book";

/*
 * Unified people lookup for Chat dialogs (PE1 / BP50 / BP33):
 * Uses the workspace's shared address-book search (searchAddressBook, with fallback to searchPeople when
 * Contacts is unavailable or known for guests). Strictly honors BP33 external chat policy settings
 * so external guests and external contacts only appear when policy permits.
 */

export type ChatExternalPolicyLevel = "off" | "trusted_domains" | "anyone";

export interface ChatExternalPolicies {
  messaging: ChatExternalPolicyLevel;
  spaces: ChatExternalPolicyLevel;
}

export type ChatPickerEntry = PickerEntry & {
  /** Workspace member/guest userId that can be passed when creating a conversation or adding a member. */
  userId?: string;
  external?: boolean;
};

let cachedPolicies: Promise<ChatExternalPolicies> | undefined;

function parsePolicy(raw: unknown): ChatExternalPolicyLevel {
  return raw === "off" || raw === "trusted_domains" || raw === "anyone" ? raw : "anyone";
}

/** Reads the caller's effective BP33 external messaging and external spaces policies from user-scope settings. */
export function chatExternalPolicy(): Promise<ChatExternalPolicies> {
  if (!cachedPolicies) {
    const pending = callCapability<{ key: string; effective: { value?: unknown } }[]>("admin.setting.list", { scope: "user" })
      .then((rows) => {
        const messaging = parsePolicy(rows.find((row) => row.key === chatPolicySettingKeys.externalMessaging)?.effective.value);
        const spaces = parsePolicy(rows.find((row) => row.key === chatPolicySettingKeys.externalSpaces)?.effective.value);
        return { messaging, spaces };
      })
      .catch(() => {
        if (cachedPolicies === pending) cachedPolicies = undefined;
        return { messaging: "off" as const, spaces: "off" as const };
      });
    cachedPolicies = pending;
  }
  return cachedPolicies;
}

export async function findPeople(
  query: string,
  options: { known?: ChatPerson[]; allowExternal?: boolean; exclude?: string[] } | ChatPerson[] = {},
): Promise<ChatPickerEntry[]> {
  const opts = Array.isArray(options) ? { known: options } : options;
  const known = opts.known ?? [];
  const allowExternal = opts.allowExternal ?? true;
  const skip = new Set(opts.exclude ?? []);
  const trimmed = query.trim();

  const sources: AddressBookSource[] = allowExternal
    ? ["directory", "contact", "other", "external"]
    : ["directory"];

  try {
    const { results } = await searchAddressBook({
      query: trimmed,
      sources,
      kinds: ["person"],
      recent: recentPeople(),
      limit: Math.min(50, 25 + skip.size),
    });
    const dirByEmail = new Map<string, ChatPickerEntry>();
    const out: ChatPickerEntry[] = [];
    const seenIds = new Set<string>();

    for (const entry of results) {
      if (entry.kind !== "person") continue;
      if (entry.source === "directory") {
        const item: ChatPickerEntry = {
          ...entry,
          userId: entry.id,
          ...(entry.guest ? { external: true } : {}),
        };
        for (const email of [entry.email, ...(entry.emails ?? [])]) {
          if (email) dirByEmail.set(email.toLowerCase(), item);
        }
        if (skip.has(entry.id)) continue;
        if (!allowExternal && entry.guest) continue;
        seenIds.add(item.id);
        out.push(item);
      }
    }

    if (allowExternal) {
      for (const entry of results) {
        if (entry.kind !== "person" || entry.source === "directory") continue;
        const emails = [entry.email, ...(entry.emails ?? [])].filter((e): e is string => Boolean(e)).map((e) => e.toLowerCase());
        if (emails.some((email) => dirByEmail.has(email))) continue;
        if (seenIds.has(entry.id) || skip.has(entry.id)) continue;
        seenIds.add(entry.id);
        out.push({
          ...entry,
          external: true,
        });
      }
    }

    if (out.length > 0 || trimmed.length > 0 || known.length === 0) {
      return out.slice(0, 20);
    }
  } catch {
    // Fall back to directory people search when Contacts address book is disabled or unavailable.
    try {
      const { results } = await searchPeople({
        query: trimmed,
        kinds: ["person"],
        recent: recentPeople(),
        limit: Math.min(50, 25 + skip.size),
      });
      const mapped = results
        .filter((entry) => entry.kind === "person" && !skip.has(entry.id) && (allowExternal || !entry.guest))
        .map((entry): ChatPickerEntry => ({
          ...fromDirectoryEntry(entry),
          userId: entry.id,
          ...(entry.guest ? { external: true } : {}),
        }));
      if (mapped.length > 0 || trimmed.length > 0 || known.length === 0) {
        return mapped.slice(0, 20);
      }
    } catch {
      // Guest fallback to known conversation participants below.
    }
  }

  const needle = trimmed.toLowerCase();
  const unique = new Map(known.map((person) => [person.id, person]));
  return [...unique.values()]
    .filter((person) => !skip.has(person.id) && (allowExternal || !person.external))
    .filter((person) => !needle || person.name.toLowerCase().includes(needle) || person.email?.toLowerCase().includes(needle))
    .slice(0, 20)
    .map((person): ChatPickerEntry => ({
      kind: "person",
      source: "directory",
      id: person.id,
      userId: person.id,
      name: person.name,
      ...(person.email ? { email: person.email } : {}),
      ...(person.picture ? { picture: person.picture } : {}),
      ...(person.external ? { guest: true as const, external: true } : {}),
    }));
}

/** Forgets cached external Chat policy after the organization changes. */
export const forgetPeople = () => { cachedPolicies = undefined; };
