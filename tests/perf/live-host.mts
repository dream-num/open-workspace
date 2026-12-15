// The load generator must never share the API's event loop or resource counters.
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test } from "node:test";
import { accountsServer, PAGE } from "../../apps/api/src/testing.ts";
import type { AttachLive } from "../../apps/api/src/live.ts";
import { countPostgresCalls } from "./postgres-calls.mts";

test("isolated Live load server", async context => {
  const [{ database, users, secondary, bus, native }] = await once(process, "message");
  let attach: AttachLive | undefined;
  const calls = database ? countPostgresCalls(false, true) : undefined;
  if (calls) context.after(() => calls.restore());
  const setup = await accountsServer(context, {
    WORKSPACE_WORKER_INTERVAL: "200",
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat",
    ...(bus ? { WORKSPACE_BUS: bus, WORKSPACE_WORKER: "", WORKSPACE_ROLES: secondary ? "api" : "api,worker" } : { WORKSPACE_WORKER: "embedded" }),
    ...(database ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: database, WORKSPACE_DATABASE_POOL: bus ? "15" : "30" } : {}),
    ...(process.env.WORKSPACE_LIVE_ROUTER ? { WORKSPACE_LIVE_ROUTER: process.env.WORKSPACE_LIVE_ROUTER } : {}),
    WORKSPACE_LIVE_DIRECT: "1", WORKSPACE_CHAT_BATCH_READS: "1",
  }, undefined, { liveTransport: open => { attach = open; } });
  const address = await setup.server.app.listen({ port: secondary ? 0 : Number(new URL(PAGE).port), host: "127.0.0.1" });
  const gateway = native ? await (await import("../../apps/api/src/testing-native-live.ts")).nativeLive(native, attach!) : undefined;
  if (gateway) context.after(() => gateway.close());
  const sessions = [];
  if (!secondary) for (const user of users) sessions.push(await setup.person(user, "member", "default", 3600_000));
  const delay = monitorEventLoopDelay();
  delay.enable();
  context.after(() => { delay.disable(); });
  process.on("message", command => {
    if (command !== "sample") return;
    const { user, system } = process.cpuUsage();
    process.send!({
      micros: user + system, peakKiB: process.resourceUsage().maxRSS, calls: calls?.read(),
      loopMaxMs: delay.max / 1e6, loopP95Ms: delay.percentile(95) / 1e6, pipe: gateway?.sample(),
    });
    delay.reset();
  });
  process.send!({ sessions, address, live: gateway?.address ?? address, nativePid: gateway?.pid, pid: process.pid });
  if (process.connected) await once(process, "disconnect");
});
