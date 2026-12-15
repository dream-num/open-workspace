import { chatPolicySettingKeys } from "@open-workspace/chat-contracts/settings";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";

/*
 * Unified people lookup for Chat dialogs (PE1 / BP50 / BP33):
 * The shared picker handles search and visibility. Chat limits external contacts under BP33.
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

export function chatSuggestions(results: PickerEntry[], allowExternal: boolean, chosenEmails: string[]): ChatPickerEntry[] {
  const dirByEmail = new Set(chosenEmails.map(email => email.toLowerCase()));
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
        if (email) dirByEmail.add(email.toLowerCase());
      }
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
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      out.push({
        ...entry,
        external: true,
      });
    }
  }

  return out;
}

/** Forgets cached external Chat policy after the organization changes. */
export const forgetPeople = () => { cachedPolicies = undefined; };
