import type { ChatPlatformConnector, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { ATTEMPT_TIMEOUT } from "@open-workspace/server-core/subscriptions";

/** Microsoft.IdentityModel's `ConfigurationManager.DefaultRefreshInterval`: a configuration asked for again sooner
 * than five minutes after the last reading is not read again. It bounds how often a refused delivery reads the keys. */
export const keysRefreshAfterMs = 5 * 60_000;
// A platform's chain of documents is short (Bot Framework's is two). A connector that keeps naming addresses is stopped.
const maxReads = 4;

interface Kept { keys: string; readAt: number; until: number }

/**
 * The keys platforms publish for what they sign, read through the guarded transport outside any transaction and
 * kept in this process for each platform, never for an installation: they are the platform's, not a credential.
 */
export function publishedKeys(transport: GuardedOutsideTransport, now: () => number) {
  const kept = new Map<string, Kept>();
  const reading = new Map<string, Promise<string | undefined>>();

  async function read(connector: ChatPlatformConnector): Promise<string | undefined> {
    const answers: PlatformResponse[] = [];
    for (let reads = 0; reads <= maxReads; reads++) {
      const step = connector.signingKeys!(answers);
      if ("keys" in step) {
        const at = now();
        kept.set(connector.platform, { keys: step.keys, readAt: at, until: at + step.keepFor * 1000 });
        return step.keys;
      }
      if ("failed" in step) return undefined;
      const address = URL.parse(step.read);
      if (address?.protocol !== "https:" || reads === maxReads) return undefined;
      try {
        answers.push(await transport({ method: "GET", url: address.href, headers: { accept: "application/json" }, body: "", timeoutMs: ATTEMPT_TIMEOUT }));
      } catch {
        // The platform did not answer. What was kept stays until its time, and the next delivery asks again.
        return undefined;
      }
    }
    return undefined;
  }

  /** One reading at a time for each platform: deliveries that arrive together wait for the same answers. */
  function once(connector: ChatPlatformConnector) {
    const running = reading.get(connector.platform);
    if (running) return running;
    const started = read(connector).finally(() => reading.delete(connector.platform));
    reading.set(connector.platform, started);
    return started;
  }

  return {
    /** The keys kept for the platform, read first when there are none or they are past their time. */
    async current(connector: ChatPlatformConnector): Promise<string | undefined> {
      const entry = kept.get(connector.platform);
      if (entry && entry.until > now()) return entry.keys;
      return await once(connector) ?? (entry && entry.until > now() ? entry.keys : undefined);
    },
    /** After a delivery did not verify: the keys read again, so that a key the platform has just added is found,
     * or nothing when what is kept was read within the last five minutes. */
    async refreshed(connector: ChatPlatformConnector): Promise<string | undefined> {
      const entry = kept.get(connector.platform);
      if (entry && now() - entry.readAt < keysRefreshAfterMs) return undefined;
      return once(connector);
    },
  };
}

export type PublishedKeys = ReturnType<typeof publishedKeys>;
