import { interfaceLanguages } from "@open-workspace/core/localization";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { TextTranslator } from "@open-workspace/server-core/translation";
import type { OfficeComments } from "../comments.ts";
import { readComment } from "./comment-text.ts";
import { command, id } from "./define.ts";

const identifier = { type: "string", minLength: 1, maxLength: 200 };
const unavailable = "This organization has no translator for comments.";

export function commentTranslation(comments: Pick<OfficeComments, "threads">, translator: () => TextTranslator | undefined): Capability {
  return {
    definition: {
      ...command, id: "office.comment.translate", effect: "external", openWorld: true, idempotent: false, requires: { scopes: ["read"] },
      acts: [{ act: "translate", resource: "drive.file", target: "id", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Translates one visible Office comment for its reader with the organization's translator. Neither the comment nor its document is changed.",
      input: { type: "object", additionalProperties: false, required: ["id", "threadId", "commentId", "to"], properties: {
        id, threadId: identifier, commentId: identifier, to: { type: "string", enum: interfaceLanguages.map(({ tag }) => tag) },
      } },
      output: { type: "object", required: ["text"], properties: { text: { type: "string" }, sameLanguage: { type: "boolean" } } },
    },
    availability: context => translator()?.available(context) ?? { state: "not_configured", reason: unavailable },
    resources: ({ id }, context) => [{ resource: { workspace: context.workspace, type: "drive.file", id: id as string }, action: "read" }],
    async run(input, context, signal) {
      const { id, threadId, commentId, to } = input as Record<string, string>;
      const service = translator();
      if (!service) throw new WorkspaceError("not_configured", unavailable);
      // The collaboration read checks the reader's current access, including the visibility of the anchor.
      async function source() {
        const [thread] = await comments.threads(context, id, threadId);
        const comment = thread?.comments.find(each => each.commentId === commentId);
        if (!comment) throw new WorkspaceError("not_found", "This comment is no longer available.");
        // Use only the words as posted, never current directory names, attachments or client-supplied text.
        return readComment(comment.body, new Map());
      }
      const text = await source();
      if (!text.trim()) throw new WorkspaceError("invalid_input", "This comment has no text to translate.");
      const authorize = async () => {
        if (await source() !== text) throw new WorkspaceError("conflict", "The comment changed. Translate it again.");
      };
      const result = await service.translate({ text, to, authorize, signal }, context);
      await authorize();
      return { text: result.text, sameLanguage: result.sameLanguage };
    },
  };
}
