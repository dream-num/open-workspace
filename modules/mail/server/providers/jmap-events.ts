import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { ReadableStream as NodeStream } from "node:stream/web";

/** Read RFC 8620 state events. Ping and other accounts' updates never trigger a mailbox read. */
export async function readMailEvents(body: ReadableStream<Uint8Array>, accountId: string, changed: () => void, activity: () => void) {
  const stream = Readable.fromWeb(body as NodeStream<Uint8Array>);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let event = "", data = "";
  try {
    for await (const line of lines) {
      activity();
      if (!line) {
        if (event === "state" && data) {
          const state = JSON.parse(data) as { "@type"?: string; changed?: Record<string, { Email?: unknown }> };
          if (state?.["@type"] === "StateChange" && typeof state.changed?.[accountId]?.Email === "string") changed();
        }
        event = ""; data = "";
      } else {
        const split = line.indexOf(":");
        const field = split < 0 ? line : line.slice(0, split);
        const value = split < 0 ? "" : line.slice(split + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "data") data += value + "\n";
        if (data.length > 1024 * 1024) throw new Error("The mail event exceeded the accepted size.");
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}
