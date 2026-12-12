import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { MENTION_CANNOT_READ, writableMentionName } from "@open-workspace/core/office-mention";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { ToolInputError } from "./define.ts";

/*
 * Whom a program may mention in a document, in its text (MN2) and in a comment (MN3): someone the caller may find in the
 * directory, and, unless the caller chose to tell nobody, someone who may read the document.
 */
export interface MentionableOptions {
  /** Decides whether the person named may read the document, as it is asked again when the mention's delay ends (MN1). */
  authorization(): Pick<Authorization, "check"> | undefined;
  /** The names the directory has now for the people named, those the caller may find (PAT-05, BP51). */
  names(context: ExecutionContext, people: string[]): Promise<Map<string, string>>;
  /** Of those named, the people the caller may mention, by the same rule the commit's delivery asks. */
  findable(context: ExecutionContext, people: string[]): Promise<Set<string>>;
}

export async function mayReadMention(decides: Pick<Authorization, "check"> | undefined, workspace: string, person: string, file: string) {
  if (!decides) return true;
  const reader: ExecutionContext = { workspace, actor: { id: person, name: person, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() };
  try {
    await decides.check(reader, { workspace, type: FILE_RESOURCE_TYPE, id: file }, "read");
    return true;
  } catch (error) {
    if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden")) return false;
    throw error;
  }
}

/** Answers the name to write for the person, or refuses with the reason. */
export function mentionable({ authorization, names, findable }: MentionableOptions) {
  return async (context: ExecutionContext, file: string, person: string, withoutNotifying: boolean | undefined, allowShare = false): Promise<{ name: string; needsShare: boolean }> => {
    const name = (await findable(context, [person])).has(person) ? (await names(context, [person])).get(person) : undefined;
    // Someone the caller may not find and someone who does not exist get one answer (BP51).
    if (name === undefined) throw new WorkspaceError("not_found", "There is no such person in your directory.", { hint: "Find the person's id with `organization.people.search`.", hintCapabilities: ["organization.people.search"] });
    if (!writableMentionName(name)) throw new ToolInputError("This person's name cannot be written in a document.");
    if (!withoutNotifying && !await mayReadMention(authorization(), context.workspace, person, file)) {
      if (allowShare) return { name, needsShare: true };
      throw new WorkspaceError("precondition_failed", `${name} cannot open this document, so nothing was written and nobody was told.`, {
        detail: { reason: MENTION_CANNOT_READ, person }, retryable: false,
        hint: "Give them access with `drive.access.grant` first, or mention them with withoutNotifying set to true.", hintCapabilities: ["drive.access.grant"],
      });
    }
    return { name, needsShare: false };
  };
}
