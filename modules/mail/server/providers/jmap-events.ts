const MAX_EVENT_BYTES = 1024 * 1024;

/** Read RFC 8620 state events. Ping and other accounts' updates never trigger a mailbox read. */
export async function readMailEvents(body: ReadableStream<Uint8Array>, accountId: string, changed: () => void, activity: () => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let buffer = new Uint8Array(512), length = 0, eventBytes = 0;
  let first = true, afterCR = false, ended = false, event = "", data: string[] = [];

  function finishLine() {
    let line = decoder.decode(buffer.subarray(0, length));
    if (first) { line = line.replace(/^\uFEFF/, ""); first = false; }
    length = 0;
    if (!line) {
      if (event === "state" && data.length) {
        const state = JSON.parse(data.join("\n")) as { "@type"?: string; changed?: Record<string, { Email?: unknown }> };
        if (state?.["@type"] === "StateChange" && typeof state.changed?.[accountId]?.Email === "string") changed();
      }
      event = "";
      data = [];
      return true;
    }
    const split = line.indexOf(":");
    const field = split < 0 ? line : line.slice(0, split);
    const value = split < 0 ? "" : line.slice(split + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    return false;
  }

  function countByte() {
    // Count before retaining bytes, including pending lines, comments, unknown fields and split CRLF.
    if (++eventBytes > MAX_EVENT_BYTES) throw new Error("The mail event exceeded the accepted size.");
  }

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      activity();
      for (const byte of value) {
        if (afterCR) {
          afterCR = false;
          if (byte === 10) {
            countByte();
            if (ended) eventBytes = 0;
            continue;
          }
          if (ended) eventBytes = 0;
        }
        countByte();
        if (byte === 13 || byte === 10) {
          afterCR = byte === 13;
          ended = finishLine();
          if (ended && !afterCR) eventBytes = 0;
        } else {
          if (length === buffer.length) {
            const grown = new Uint8Array(Math.min(2 * length, MAX_EVENT_BYTES));
            grown.set(buffer);
            buffer = grown;
          }
          buffer[length++] = byte;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
