import { compose } from "../../apps/api/src/server.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { countPostgresCalls } from "./postgres-calls.mts";
import type { SuiteNode } from "./enterprise-load.mts";
import type { SearchMode } from "./enterprise-workday.mts";

type Startup = { url: string; directory: string; pool: number; metrics: boolean; pgCalls: boolean;
  workday?: { suite?: SuiteNode; worker: boolean; workerOnly?: boolean; bus: string; searchMode?: SearchMode } };

process.once("message", async ({ url, directory, pool, metrics, pgCalls, workday }: Startup) => {
  const counter = pgCalls ? countPostgresCalls() : undefined;
  if (counter) process.on("message", message => {
    if (message === "pgCalls") process.send!(counter.read());
    if (message === "resources") {
      const { user, system } = process.cpuUsage();
      process.send!({ calls: counter.read(), micros: user + system, rss: process.memoryUsage.rss(), peakKiB: process.resourceUsage().maxRSS });
    }
  });
  const config = readConfig({
    WORKSPACE_DATA: directory, WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url,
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
      WORKSPACE_WORKER: "", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_SEARCH_ENGINE: "database",
      WORKSPACE_LIVE_DIRECT: "1", WORKSPACE_CHAT_BATCH_READS: "1",
    }),
  });
  const server = await compose(config, undefined, undefined, {
    outsideTransport: async () => { throw new Error("Outside network disabled during benchmark."); },
  });
  process.once("disconnect", async () => {
    await server.close();
    counter?.restore();
    process.exit(0);
  });
  if (workday?.workerOnly) {
    process.send!({ workerReady: true });
    return;
  }
  const address = await server.app.listen({ host: "127.0.0.1", port: 0 });
  const scrape = metrics ? (await server.notes()).map(note => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean) : undefined;
  process.send!({ address, scrape });
});
