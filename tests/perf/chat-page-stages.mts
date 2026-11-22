import { writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";

/** Observe one real Chat tab without extra page reads or changes to product delivery. */
export async function traceChatPage(page: Page) {
  const wire = new Map<string, { published: number; received: number }>();
  const session = await page.context().newCDPSession(page);
  let wallOffset: number | undefined;
  if (process.env.CHAT_PAGE_CPU_PROFILE) {
    await session.send("Profiler.enable");
    await session.send("Profiler.setSamplingInterval", { interval: 2000 });
    await session.send("Profiler.start");
  }
  await session.send("Network.enable");
  session.on("Network.requestWillBeSent", ({ timestamp, wallTime }) => {
    wallOffset ??= (wallTime - timestamp) * 1000;
  });
  session.on("Network.webSocketFrameReceived", ({ response, timestamp }) => {
    if (wallOffset === undefined || response.opcode !== 1 || !response.payloadData.includes('"chat.message.created"')) return;
    const frame = JSON.parse(response.payloadData);
    const event = frame.event;
    if (frame.type !== "event" || event?.type !== "chat.message.created" || !event.data?.message) return;
    if (!wire.has(event.data.message)) wire.set(event.data.message, {
      published: Date.parse(event.time), received: Math.round(timestamp * 1000 + wallOffset),
    });
  });

  type PageTimes = { requested: number; headers: number; parsed: number };
  type Trace = { pages: number; messages: Record<string, PageTimes> };
  await page.addInitScript(() => {
    const trace: Trace = { pages: 0, messages: {} };
    (window as Window & { chatPageStages?: Trace }).chatPageStages = trace;
    const fetchPage = window.fetch.bind(window);
    window.fetch = async function (...args) {
      // callCapability passes the route as a string. Timing only the subscribed reader's message pages
      // avoids logging message text or adding a second request to replay the page.
      if (typeof args[0] !== "string" || !args[0].endsWith("/capabilities/chat.message.list")) return fetchPage(...args);
      const requested = Date.now();
      const result = await fetchPage(...args);
      const headers = Date.now();
      const parse = result.json.bind(result);
      result.json = async function () {
        const body = await parse();
        const parsed = Date.now();
        trace.pages++;
        for (const message of body.messages ?? []) trace.messages[message.id] ??= { requested, headers, parsed };
        return body;
      };
      return result;
    };
  });

  return async (sent: { id: string; sentAt: number }[], seen: Record<string, number>) => {
    const pageTrace = await page.evaluate(() => (window as Window & { chatPageStages: Trace }).chatPageStages);
    const rows = sent.flatMap(({ id, sentAt }) => {
      const event = wire.get(id);
      const list = pageTrace.messages[id];
      return event && list && seen[id] !== undefined ? [{ sentAt, ...event, ...list, dom: seen[id] }] : [];
    });
    const spread = (values: number[]) => {
      const sorted = values.toSorted((a, b) => a - b);
      return { n: sorted.length, p50: sorted[Math.ceil(sorted.length / 2) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
    };
    const causal = rows.filter(row => row.requested >= row.received);
    console.log("CHAT_BROWSER_STAGES", JSON.stringify({
      samples: sent.length, frames: wire.size, lists: pageTrace.pages, matched: rows.length,
      selectedByEarlierPage: rows.length - causal.length,
      providerToEnvelope: spread(rows.map(row => row.published - row.sentAt)),
      envelopeToNetworkFrame: spread(rows.map(row => row.received - row.published)),
      networkFrameToParsed: spread(rows.map(row => row.parsed - row.received)),
      networkFrameToLaterRequest: spread(causal.map(row => row.requested - row.received)),
      listStartToHeaders: spread(rows.map(row => row.headers - row.requested)),
      listHeadersToParsed: spread(rows.map(row => row.parsed - row.headers)),
      listParsedToDom: spread(rows.map(row => row.dom - row.parsed)),
      providerToDom: spread(rows.map(row => row.dom - row.sentAt)),
    }));
    if (process.env.CHAT_PAGE_CPU_PROFILE) {
      const { profile } = await session.send("Profiler.stop");
      await writeFile(process.env.CHAT_PAGE_CPU_PROFILE, JSON.stringify(profile));
    }
    await session.detach();
  };
}
