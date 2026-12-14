// Started over IPC by chat-company.mts. Use the same test factory and lifecycle as
// the first API. The parent keeps the generator, the fixture and by default the only worker.
import { once } from "node:events";
import { test } from "node:test";
import { accountsServer } from "../../apps/api/src/testing.ts";
import { countQueries } from "./chat-company-queries.mts";

test("RT1: a peer serves its share of the company until the generator disconnects", async context => {
  const disconnected = once(process, "disconnect");
  const setup = once(process, "message");
  process.send?.("ready");
  const message = await Promise.race([setup, disconnected.then(() => undefined)]);
  if (!message) return;
  const [settings] = message;
  if (process.env.WORKSPACE_TEST_PG_PROJECTION === "1") await import("../../platform/database/src/testing/native-client.mts");
  const native = process.env.WORKSPACE_TEST_PG_NATIVE ? await import("../../platform/database/src/testing/native-client.mts") : undefined;
  const calls = countQueries(context, native?.transportCounts);
  const { server } = await accountsServer(context, settings);
  const base = settings.WORKSPACE_ROLES === "worker" ? "" : await server.app.listen({ port: Number(process.env.CHAT_COMPANY_PORT ?? 0), host: "127.0.0.1" });
  if (!process.connected) return;
  process.on("message", () => {
    const { user, system } = process.cpuUsage();
    process.send?.({ micros: user + system, peakKiB: process.resourceUsage().maxRSS, native: native?.transportCounts,
      calls: calls?.read(), timing: calls?.timing?.() });
  });
  process.send?.(base);
  await disconnected;
});
