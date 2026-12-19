export const recapRequest = /^(?:looking back,?\s+)?(?:please\s+)?(?:(?:summari[sz]e|recap) (?:the above|our conversation|this conversation|our discussion|the previous messages|the main (?:subject|topic) of (?:the |our )?[\w -]+ (?:entries|messages)(?: in one (?:short )?sentence)?)|(?:\u8bf7|\u5e2e\u6211)*(?:\u603b\u7ed3|\u6982\u62ec)(?:\u4e00\u4e0b)?(?:\u4e0a\u6587|\u4ee5\u4e0a|\u524d\u9762\u7684\u5bf9\u8bdd))[.!\u3002\uff01]?$/iu;

/** Extract a common statement only from uniform records. Do not discard a
 * distinct qualifier, a trailing exception or a substantive reply. */
export function repeatedTopic(turns: readonly { prompt: string; answer: string }[]) {
  let topic: string | undefined;
  let records = 0;
  for (const { prompt, answer } of turns) {
    if (recapRequest.test(prompt.trim())) {
      if (!topic || answer.trim() !== topic) return;
      continue;
    }
    if (!/^(?:acknowledged|noted|ok|received)[.!]?$/i.test(answer.trim())) return;
    const body = prompt.trim().replace(/^(?:(?:entry|record|message|item)\s+)?\d+[:.)]\s+/i, "");
    const first = /^[\p{L}\p{N}][\p{L}\p{N} ',’-]{2,240}[.\u3002](?=\s|$)/u.exec(body)?.[0];
    if (!first || (topic && first !== topic)) return;
    const parts = body.split(first);
    // A bounded input may end mid-copy. Accept only an exact prefix after repeated full copies.
    const tail = parts.pop()!.trim();
    if (parts.some(part => part.trim()) || (tail && (parts.length < 2 || !first.startsWith(tail)))) return;
    topic = first;
    records++;
  }
  if (records > 1) return topic;
}
