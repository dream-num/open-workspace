import type { Page } from "@playwright/test";

export type Recorded = { constraints: MediaStreamConstraints; tracks: MediaStreamTrack[] }[];

export type Signaled = { sent?: { requestId: string; method: string; payload: { source?: string; producer?: string } }; got?: { requestId?: string; result?: { producer?: string } } }[];

/**
 * Lets the page use the stand-in devices, and records two things a test cannot see otherwise: what the page asks the
 * browser for, with the tracks it was given, and what its own client says on the call's signaling connection. The
 * list of a call's tracks exists only there: no capability answers it.
 */
export async function watchCapture(page: Page, origin: string, signalingProtocol?: string) {
  await page.context().grantPermissions(["microphone", "camera"], { origin });
  await page.addInitScript((pinned) => {
    const devices = navigator.mediaDevices;
    // A blank page between two visits has no devices.
    if (!devices) return;
    const original = devices.getUserMedia.bind(devices);
    const recorded: { constraints: MediaStreamConstraints; tracks: MediaStreamTrack[] }[] = [];
    (window as unknown as { recorded: typeof recorded }).recorded = recorded;
    devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      const stream = await original(constraints);
      recorded.push({ constraints: constraints ?? {}, tracks: stream.getTracks() });
      return stream;
    };
    const signaled: { sent?: unknown; got?: unknown }[] = [];
    (window as unknown as { signaled: typeof signaled }).signaled = signaled;
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, pinned && String(url).includes("/rtc/signaling") ? [pinned] : protocols);
        if (!String(url).includes("/rtc/signaling")) return;
        this.addEventListener("message", (event) => { try { signaled.push({ got: JSON.parse(String(event.data)) }); } catch { /* Not a message of the protocol. */ } });
        const send = this.send.bind(this);
        this.send = (data) => { try { signaled.push({ sent: JSON.parse(String(data)) }); } catch { /* Not a message of the protocol. */ } send(data); };
      }
    };
  }, signalingProtocol);
}
/** The producers this page's own client was answered, in order: the handles a client holds. */
export const made = (page: Page): Promise<{ source: string; id: string }[]> => page.evaluate(() => {
  const signaled = (window as unknown as { signaled: Signaled }).signaled;
  return signaled.flatMap((entry) => {
    if (entry.sent?.method !== "producer.create") return [];
    const answer = signaled.find((other) => other.got?.requestId === entry.sent!.requestId)?.got?.result?.producer;
    return answer ? [{ source: entry.sent.payload.source ?? "", id: answer }] : [];
  });
});
