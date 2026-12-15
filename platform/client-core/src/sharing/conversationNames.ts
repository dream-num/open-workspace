import { useEffect, useState } from "react";
import type { Subject } from "@open-workspace/core/access";
import type { Department } from "@open-workspace/core/departments";
import { callCapability } from "../capabilities";

interface Conversation {
  id: string;
  kind: string;
  name: string;
  people: { id: string; name: string }[];
}

interface ChatLabel { name: string; channel: "department" | "room" | "person" }

/** Only resolve grants through conversations visible to the current user. */
export function useConversationNames(grants: { subject: Subject }[] | undefined, me?: string) {
  const [names, setNames] = useState(new Map<string, ChatLabel>());
  useEffect(() => {
    const ids = [...new Set(grants?.flatMap(({ subject }) => subject.kind === "chat.conversation" ? [subject.id] : []))];
    if (!ids.length) return;
    let active = true;
    async function load() {
      const result = new Map<string, ChatLabel>();
      const departments = await callCapability<{ departments: Department[] }>("organization.department.list", {})
        .then(value => value.departments, () => []);
      const linked = new Set(departments.map(dep => dep.chatSpaceId));
      // The conversation list accepts at most 100 ids per call.
      for (let i = 0; active && i < ids.length; i += 100) {
        const rooms = await callCapability<Conversation[]>("chat.conversation.list", { ids: ids.slice(i, i + 100) }).catch(() => []);
        for (const room of rooms) {
          const name = room.name || room.people.filter(person => person.id !== me).map(person => person.name).join(", ");
          if (name) result.set(room.id, { name, channel: linked.has(room.id) ? "department" : room.kind === "direct" ? "person" : "room" });
        }
      }
      if (active) setNames(result);
    }
    void load();
    return () => { active = false; };
  }, [grants, me]);
  return names;
}
