import type { ChatPerson } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";

/*
 * Who can be found when starting a conversation or adding people. A plain picker for now: another package (PE1) is
 * building the workspace's shared PeoplePicker in platform/client-core, and once it is there it takes this function's
 * place. Members find the organization's directory; a guest sees only the people of their own conversations (CHAT-064).
 */

interface Directory { userId: string; name: string; email?: string; picture?: string; role: string; state: string }

let directory: Promise<ChatPerson[] | undefined> | undefined;

export async function findPeople(query: string, known: ChatPerson[] = []): Promise<ChatPerson[]> {
  directory ??= callCapability<Directory[]>("organization.member.list").then(
    (members) => members.filter((member) => member.state === "active").map((member) => ({
      id: member.userId, name: member.name, ...(member.email ? { email: member.email } : {}), ...(member.picture ? { picture: member.picture } : {}),
      ...(member.role === "guest" ? { external: true } : {}),
    })),
    () => undefined);
  const everyone = await directory ?? known;
  const text = query.trim().toLowerCase();
  const unique = new Map(everyone.map((person) => [person.id, person]));
  return [...unique.values()].filter((person) => !text || person.name.toLowerCase().includes(text) || person.email?.toLowerCase().includes(text)).slice(0, 20);
}

/** Forgets the directory read, after the organization changed. */
export const forgetPeople = () => { directory = undefined; };
