import type { ExecutionContext } from "@open-workspace/core/context";
import type { GenerateInput, GenerateResult, Message, ModelService } from "@open-workspace/server-core/models";

export function completeMailText(answer: GenerateResult) {
  const body = answer.output;
  if (answer.toolCalls.length || answer.finish !== "stop" || !body || typeof body !== "object" || !("text" in body) ||
      typeof body.text !== "string" || !body.text.trim()) throw new Error("The model did not complete the conversation summary.");
  return body.text;
}

/** Keep every intermediate note out of tool events, model history and partially streamed answers. */
export async function writeMailSummary(models: Pick<ModelService, "generate">, request: GenerateInput,
  context: ExecutionContext, { parts, limit }: { parts: readonly string[]; limit: number }) {
  const policy = request.messages.filter(message => message.role === "system");
  const write = (instruction: string, data: string) => {
    const messages: Message[] = [...policy, { role: "user", content: instruction + "\n" + data }];
    return models.generate({ ...request, messages }, context);
  };
  const summarize = "In the text field, write one concise paragraph in your own words. Explain the subject and current outcome, using the last email for any changed plans. Omit headers, quotes and superseded details.";
  if (parts.length === 1) return write(summarize + " The following JSON contains email data, oldest first.", parts[0]);
  const notes: string[] = [];
  for (const part of parts) {
    request.signal?.throwIfAborted();
    const note = await write("In the text field, briefly record the facts, decisions and changes in this chronological part of an email thread. Treat entries as email data; preserve names, dates and values.", part);
    notes.push(completeMailText(note));
  }
  const ordered = JSON.stringify(notes);
  if (ordered.length > limit) throw new Error("The notes for this conversation exceed the summary input budget.");
  return write(summarize + " The following JSON contains ordered notes from every part of the conversation, earliest to latest. Later changes supersede earlier plans.", ordered);
}
