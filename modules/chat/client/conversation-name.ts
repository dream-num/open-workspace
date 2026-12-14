import type { ChatPerson, ConversationView } from "@open-workspace/chat-contracts";

const personDisplayName = (person: ChatPerson, t: (id: string, params?: Record<string, string>) => string) =>
  person.state === "erased" ? t("chat.deletedUser") : (person.name || t("chat.formerMember"));

export const nameOf = (view: Pick<ConversationView, "kind" | "name" | "people">, me: string, t: (id: string, params?: Record<string, string>) => string) =>
  view.kind === "space" ? view.name
  // One's own conversation is named as Google Chat names it, after its person (BRG-012).
  : view.kind === "self" ? t("chat.self.name", { name: view.people.find((person) => person.id === me)?.name ?? view.people[0]?.name ?? "" })
  : view.people.filter((person) => person.id !== me).map((person) => personDisplayName(person, t)).join(", ") || t("chat.justYou");
