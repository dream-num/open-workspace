import { CALL_AGENT_DEFAULTS } from "@open-workspace/core/call-agent";
import type { SpokenPrefix } from "@open-workspace/server-core/call-agents";

/** Keep at most one phrase synthesizing ahead of playback. Coalesce any backlog. */
export function spokenReplyStream(
  signal: AbortSignal,
  speak: (run: string, text: string, prefix?: SpokenPrefix) => Promise<void>,
  cancel: (error: unknown) => void,
) {
  let received = "";
  let sent = 0;
  let closed = false;
  const pending: Promise<boolean>[] = [];

  function prefix(): SpokenPrefix | undefined {
    if (!sent) return;
    return { text: received.slice(0, sent).trimStart(), completed: pending.at(-1) ?? Promise.resolve(true) };
  }

  function pump(run: string) {
    if (closed || pending.length >= 2 || signal.aborted) return;
    const remainder = received.slice(sent);
    // A following word confirms a boundary and leaves a tail for the final
    // audited answer. Keep decimals, addresses and initials together.
    const boundary = /(?:[!?\u3002\uff01\uff1f]+|(?<!\b[A-Za-z])\.(?=\s))["'\u201d\u2019\u300d)]*\s*(?=\S)/gu;
    let end = 0;
    for (const match of remainder.matchAll(boundary)) {
      end = match.index + match[0].length;
      if (!sent) break;
    }
    // For a long opening sentence, a clause can reach synthesis sooner.
    if (!sent && !end) {
      const clause = /^.{6,}?[,\uff0c]\s*(?=[^\s\d])/u.exec(remainder);
      if (clause) end = clause[0].length;
    }
    if (!end) return;
    const text = remainder.slice(0, end).trim();
    const before = prefix();
    sent += end;
    const playing = speak(run, text, before).then(() => !signal.aborted, error => {
      closed = true;
      cancel(error);
      return false;
    });
    pending.push(playing);
    // A single delta can already contain several complete sentences.
    if (pending.length < 2) pump(run);
    void playing.then(ok => {
      pending.splice(pending.indexOf(playing), 1);
      if (ok) pump(run);
    });
  }

  return {
    push(run: string, delta: string) {
      if (closed || signal.aborted) return;
      if (received.length + delta.length > CALL_AGENT_DEFAULTS.sayCharacters) {
        closed = true;
        cancel(new Error("The spoken reply exceeds the call's character limit."));
        return;
      }
      received += delta;
      pump(run);
    },
    async finish(answer: string) {
      closed = true;
      if (signal.aborted) return;
      const before = prefix();
      if (!before) return { prefix: undefined, tail: answer };
      // Cancel immediately if the final answer contradicts queued speech.
      if (!answer.startsWith(before.text)) return;
      const tail = answer.slice(before.text.length).trim();
      if (!tail) return;
      if (pending.length === 2) await pending[0];
      if (signal.aborted) return;
      return { prefix: before, tail };
    },
  };
}
