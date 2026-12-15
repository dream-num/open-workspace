import { createRequire } from "node:module";
import { compose } from "../../apps/api/src/server.ts";
import type { AttachLive } from "../../apps/api/src/live.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import type { LocalBinding } from "../../platform/server-core/src/events/live-router.ts";
import { countPostgresCalls } from "./postgres-calls.mts";
import type { SuiteNode } from "./enterprise-load.mts";
import type { SearchMode } from "./enterprise-workday.mts";

type Startup = { url: string; directory: string; pool: number; metrics: boolean; pgCalls: boolean;
  workday?: { suite?: SuiteNode; worker: boolean; workerOnly?: boolean; bus: string; searchEngine?: "database" | "tantivy"; searchMode?: SearchMode } };

process.once("message", async ({ url, directory, pool, metrics, pgCalls, workday }: Startup) => {
  const counter = pgCalls ? countPostgresCalls(false, !!workday) : undefined;
  const artifact = process.env.WORKSPACE_TEST_LIVE_NATIVE;
  const native: LocalBinding | undefined = artifact ? createRequire(import.meta.url)(artifact) : undefined;
  let nativeSelections = 0;
  if (counter) process.on("message", message => {
    if (message === "pgCalls") process.send!(counter.read());
    if (message === "resources") {
      const { user, system } = process.cpuUsage();
      process.send!({ calls: counter.read(), groups: counter.groups(), micros: user + system, rss: process.memoryUsage.rss(),
        peakKiB: process.resourceUsage().maxRSS, nativeSelections: native && nativeSelections });
    }
  });
  const config = readConfig({
    WORKSPACE_DATA: directory, WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url,
    // Use the same isolated object namespace for every role in a trial, including on the single-node control.
    ...(workday && process.env.WORKSPACE_TEST_S3_ENDPOINT && {
      WORKSPACE_STORAGE: "s3", WORKSPACE_S3_ENDPOINT: process.env.WORKSPACE_TEST_S3_ENDPOINT,
      WORKSPACE_S3_BUCKET: process.env.WORKSPACE_TEST_S3_BUCKET ?? "workspace",
      WORKSPACE_S3_PREFIX: "workday/" + new URL(url).pathname.slice(1), WORKSPACE_S3_FORCE_PATH_STYLE: "true",
      WORKSPACE_S3_ACCESS_KEY_ID: process.env.WORKSPACE_TEST_S3_ACCESS_KEY_ID ?? "workspace",
      WORKSPACE_S3_SECRET_ACCESS_KEY: process.env.WORKSPACE_TEST_S3_SECRET_ACCESS_KEY ?? "workspace-test-only",
    }),
    WORKSPACE_DATABASE_POOL: String(pool), WORKSPACE_AUTH: "oidc", WORKSPACE_URL: "http://127.0.0.1:4999",
    WORKSPACE_METRICS: metrics ? "127.0.0.1:0" : "off",
    WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace",
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off", WORKSPACE_LOG_LEVEL: "error",
    ...(workday?.suite && { WORKSPACE_SECRET_KEY: workday.suite.key, WORKSPACE_TESTING: workday.suite.agent ? "1" : "0" }),
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,calendar,todos,forms,sites,contacts,automation,decisions"
      + (workday?.suite ? ",rtc,meet" : "") + (workday?.suite?.agent ? ",models,copilot" : "")
      + (workday ? ",chat" : "") + (workday && workday.searchMode !== "off" ? ",knowledge" : ""),
    ...(workday && {
      WORKSPACE_BUS: workday.bus, WORKSPACE_ROLES: workday.workerOnly ? "worker" : workday.worker ? "api,worker" : "api",
      WORKSPACE_WORKER: "", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_SEARCH_ENGINE: workday.searchEngine ?? "database",
      WORKSPACE_LIVE_DIRECT: "1", WORKSPACE_CHAT_BATCH_READS: "1",
    }),
  });
  const transport = workday && !workday.workerOnly ? process.env.CHAT_LOAD_NATIVE : undefined;
  let attach: AttachLive | undefined;
  const server = await compose(config, undefined, undefined, {
    ...(transport && { liveTransport: open => { attach = open; } }),
    liveBinding: native && {
      localIndex: () => native.localIndex(),
      localSlots(index, keys) {
        const slots = native.localSlots(index, keys);
        nativeSelections++;
        return slots;
      },
    },
    outsideTransport: async () => { throw new Error("Outside network disabled during benchmark."); },
  });
  const gateway = transport ? await (await import("../../apps/api/src/testing-native-live.ts")).nativeLive(transport, attach!) : undefined;
  process.once("disconnect", async () => {
    try { await server.close(); }
    finally {
      await gateway?.close();
      counter?.restore();
    }
    process.exit(0);
  });
  if (workday?.workerOnly) {
    process.send!({ workerReady: true });
    return;
  }
  const address = await server.app.listen({ host: "127.0.0.1", port: 0 });
  const scrape = metrics ? (await server.notes()).map(note => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean) : undefined;
  process.send!({ address, scrape, live: gateway?.address, nativePid: gateway?.pid });
});
