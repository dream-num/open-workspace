import type { LocalizationContext } from "@open-workspace/core/localization";
import type { Memberships, Person } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";

/*
 * Who the editors name beside a version, a comment and a cursor (K6, AGT-25, decision 0056). The directory of
 * members knows people only; a change a service account made is named by the service account's own name and marked
 * as an app, so that nobody takes it for a person, and never left as an unknown author.
 *
 * The mark is a word beside the name because Univer's history and comments show a user as a name and a picture and
 * nothing else. Its text follows the reader's interface language: English and Chinese here, the other languages with
 * the step that finalizes them.
 */

const appMarks: Record<string, string> = {
  "en-US": "{name} (app)",
  "zh-CN": "{name}（应用）",
};

/** A service account's name as the editors show it, marked as an app in the reader's language. */
export function appName(name: string, localization?: Pick<LocalizationContext, "uiLocale">): string {
  const language = localization?.uiLocale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
  return appMarks[language].replace("{name}", name);
}

/**
 * The people and service accounts of the organization among these ids: members as the directory shows them, then
 * the service accounts of the same organization, marked. An id that is neither is left out, as it was.
 */
export function peopleOf(memberships: Memberships | undefined, serviceAccounts: ServiceAccounts | undefined) {
  return async (workspace: string, ids: string[], localization?: Pick<LocalizationContext, "uiLocale">): Promise<Person[]> => {
    if (!ids.length) return [];
    const people = memberships ? await memberships.people(workspace, ids) : [];
    const named = new Set(people.map((person) => person.id));
    const rest = ids.filter((id) => !named.has(id));
    const accounts = serviceAccounts && rest.length ? await serviceAccounts.people(workspace, rest).catch(() => []) : [];
    return [...people, ...accounts.map((account) => ({ id: account.id, name: appName(account.name, localization) }))];
  };
}
