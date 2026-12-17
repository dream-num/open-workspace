import { textCost, type Message } from "@open-workspace/server-core/models";
import { pageBudget, READ_CONTEXT, type ContextSources } from "@open-workspace/server-core/agent-access";

/** Keep the latest evidence inline. Replace heavy older results without orphaning any tool calls. */
export function pageResults(messages: Message[], sources: ContextSources) {
  let remaining = 3500;
  for (const message of [...messages].reverse()) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.error || typeof part.output !== "string") continue;
      const text = part.output;
      const cost = textCost(text);
      if (cost <= remaining && cost <= pageBudget) {
        remaining -= cost;
        continue;
      }
      if (part.name === READ_CONTEXT) {
        part.output = { omitted: "Earlier page. Repeat the read if needed." };
        continue;
      }
      const source = "result/" + part.id;
      sources[source] = async () => [{ text }];
      part.output = { source, read: READ_CONTEXT, characters: text.length };
    }
  }
}
