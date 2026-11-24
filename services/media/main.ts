import { availableParallelism, hostname } from "node:os";
import { MEDIA_RPC } from "@open-workspace/core/media-service";
import { createMediasoupEngine } from "./mediasoup.ts";
import { createMediaService } from "./registry.ts";
import { serveMedia } from "./server.ts";

/*
 * Starts the media service from its own start-up configuration (docs/requirements-rtc-meet.md, section 9.2). The
 * secret is the one the workspace has as `rtc.mediaSecret`; it is read here and never printed.
 */

const env = process.env;
const fail = (message: string): never => { console.error(message); process.exit(1); };
const secret = env.WORKSPACE_RTC_MEDIA_SECRET?.trim() ?? "";
if (Buffer.byteLength(secret) < MEDIA_RPC.secretBytes) fail(`Set WORKSPACE_RTC_MEDIA_SECRET to the secret the workspace has, of at least ${MEDIA_RPC.secretBytes} bytes.`);

const whole = (name: string, fallback: number, least = 1) => {
  const text = env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= least ? value : fail(`${name} is a whole number, ${least} or more.`);
};
/** `40000-40199`, a port per transport, or `44000`, the first port of one WebRtcServer per worker. */
function ports(): number | [number, number] {
  const text = env.WORKSPACE_RTC_PORTS?.trim() || "44000";
  const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(text);
  const first = Number(range?.[1]), last = range?.[2] === undefined ? undefined : Number(range[2]);
  if (!range || first < 1024 || first > 65535 || (last !== undefined && (last < first || last > 65535))) return fail("WORKSPACE_RTC_PORTS is a port such as 44000 or a range such as 40000-40199.");
  return last === undefined ? first : [first, last];
}

const log = (line: string) => console.error(line);
const engine = await createMediasoupEngine({
  workers: whole("WORKSPACE_RTC_WORKERS", availableParallelism()),
  listenIp: env.WORKSPACE_RTC_LISTEN_IP?.trim() || "0.0.0.0",
  announcedAddress: env.WORKSPACE_RTC_ANNOUNCED_ADDRESS?.trim() || undefined,
  ports: ports(), log,
});
const service = createMediaService({
  engine, nodeId: env.WORKSPACE_RTC_NODE?.trim() || hostname(),
  consumersPerWorker: whole("WORKSPACE_RTC_CONSUMERS_PER_WORKER", 500),
});
const app = serveMedia({ service, secret, log });
const port = await app.listen(whole("PORT", 3030, 0), env.HOST ?? "127.0.0.1");
console.log(`The media service listens on port ${port} with ${engine.workers} worker${engine.workers === 1 ? "" : "s"} (${engine.name} ${engine.version}).`);
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { void app.close().then(() => process.exit(0)); });
