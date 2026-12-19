import { holdChatSocket, type KeptChatConnection } from "@open-workspace/server-core/chat-platforms";
import { decodeFrame, encodeFrame } from "./frame.ts";
import { feishuHosts, type FeishuPlatform } from "./hosts.ts";
import { parsed } from "./encryption.ts";

interface Parts { started: number; count: number; bytes: number; chunks: Map<number, Uint8Array> }

/** One reassembly cache per connection. Drop incomplete frames when the socket ends. */
function assembler() {
  const pending = new Map<string, Parts>();
  const limit = 1024 * 1024;
  return (headers: Record<string, string>, bytes: Uint8Array, now: number) => {
    const count = Number(headers.sum ?? 1), index = Number(headers.seq ?? 0), id = headers.message_id;
    if (!Number.isInteger(count) || count < 1 || count > 1024 || !Number.isInteger(index) || index < 0 || index >= count || bytes.length > limit) {
      throw new Error("Invalid event frame.");
    }
    if (count === 1) return bytes;
    for (const [key, item] of pending) if (now - item.started > 30_000) pending.delete(key);
    if (!id || (!pending.has(id) && pending.size >= 16)) throw new Error("Too many incomplete events.");
    const item = pending.get(id) ?? { started: now, count, bytes: 0, chunks: new Map<number, Uint8Array>() };
    if (item.count !== count) throw new Error("Inconsistent frame count.");
    if (!item.chunks.has(index)) {
      item.bytes += bytes.length;
      if (item.bytes > limit) throw new Error("Event too large.");
      item.chunks.set(index, Uint8Array.from(bytes));
    }
    pending.set(id, item);
    if (item.chunks.size !== count) return;
    pending.delete(id);
    return Buffer.concat(Array.from({ length: count }, (_, i) => item.chunks.get(i)!));
  };
}

function interval(seconds: unknown) {
  return typeof seconds === "number" && seconds >= 1 && seconds <= 3600 ? seconds * 1000 : 120_000;
}

export function feishuSocket(platform: FeishuPlatform): KeptChatConnection {
  return {
    async hold(session) {
      const { appId, appSecret } = session.credentials;
      if (!appId || !appSecret || !session.bootstrap) return { reason: "rejected" };
      const response = await session.bootstrap({
        method: "POST", url: feishuHosts[platform] + "/callback/ws/endpoint",
        headers: { "content-type": "application/json", locale: "en" },
        body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      });
      if (response.status === 429) return { reason: "rate_limited" };
      if (response.status !== 200) return { reason: "unreachable" };
      const endpoint = parsed(response.body);
      const data = endpoint?.data as { URL?: unknown; ClientConfig?: { PingInterval?: unknown } } | undefined;
      if (endpoint?.code !== 0 || typeof data?.URL !== "string") return { reason: "rejected" };
      const url = data.URL;
      const service = Number(URL.parse(url)?.searchParams.get("service_id"));
      if (!Number.isSafeInteger(service) || service <= 0) return { reason: "rejected" };
      const hosts = platform === "feishu" ? ["feishu.cn"] : ["larksuite.com"];
      return holdChatSocket(session, url, hosts, ({ send, end, timeout }) => {
        let period = interval(data.ClientConfig?.PingInterval);
        let pong = true;
        const combine = assembler();
        const decoder = new TextDecoder("utf-8", { fatal: true });
        function ping() {
          if (!pong) return end("dropped");
          pong = false;
          send(encodeFrame({ seq: "0", log: "0", method: 0, service, headers: [["type", "ping"]] }));
          timeout(period, ping);
        }
        return {
          async open() {
            ping();
            await session.connected("");
          },
          async frame(data) {
            if (typeof data === "string") return end("rejected");
            const frame = decodeFrame(data);
            const headers = Object.fromEntries(frame.headers);
            if (frame.method === 0 && headers.type === "pong") {
              pong = true;
              if (frame.payload?.length) period = interval(parsed(decoder.decode(frame.payload))?.PingInterval);
              return;
            }
            if (frame.method !== 1 || headers.type !== "event" || !frame.payload) return;
            const start = session.now();
            const body = combine(headers, frame.payload, start);
            if (!body) return;
            const rawBody = decoder.decode(body);
            await session.deliver({ headers: {}, rawBody }, "", () => {
              frame.headers.push(["biz_rt", String(session.now() - start)]);
              frame.payload = Buffer.from(JSON.stringify({ code: 200 }));
              send(encodeFrame(frame));
            });
          },
        };
      });
    },
  };
}
