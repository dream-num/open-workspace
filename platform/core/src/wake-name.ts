/*
 * Wake-name matching (MA3; docs/design/agent-host.md, section 4 and 14): checks whether an utterance addresses an
 * agent by name at the start of a clause, in English or Chinese, and extracts the task that follows it. Shared by
 * Meet's own-microphone listener on the page and Copilot's live call loop on the server.
 */

/** A direct address can start a new clause in a final utterance. */
export function addressedTask(name: string, utterance: string): string | undefined {
  const words = utterance.trim().normalize("NFC");
  const literalName = name.trim().normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!literalName) return undefined;
  const clause = "(?:^|[,;.!?\\u3001\\u3002\\uff0c\\uff01\\uff1f\\uff1b]\\s*)";
  const address = new RegExp(clause + "(?:(?:hey|hi|okay|ok)[\\s,]+)?" + literalName, "iu").exec(words);
  if (!address) return undefined;
  const rest = words.slice(address.index + address[0].length);
  if (!rest) return "";
  const separator = /^[\s,:;.!?\u3001\u3002\uff0c\uff01\uff1f\uff1a\uff1b]+/u.exec(rest);
  if (separator) return rest.slice(separator[0].length).trim();
  // Chinese ASR may join the name directly to "please" or "help me" without a space or a comma.
  if (/^(?:\u8bf7|\u8acb|\u5e2e\u6211|\u5e6b\u6211)/u.test(rest)) return rest;
  return undefined;
}
