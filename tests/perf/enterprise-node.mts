import { compose } from "../../apps/api/src/server.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";

process.once("message", async ({ url, directory, pool, metrics }: { url: string; directory: string; pool: number; metrics: boolean }) => {
  const config = readConfig({
    WORKSPACE_DATA: directory, WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url,
    WORKSPACE_DATABASE_POOL: String(pool), WORKSPACE_AUTH: "oidc", WORKSPACE_URL: "http://127.0.0.1:4999",
    WORKSPACE_METRICS: metrics ? "127.0.0.1:0" : "off",
    WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace",
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off", WORKSPACE_LOG_LEVEL: "error",
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,calendar,todos,forms,sites,contacts,automation,decisions",
  });
  const server = await compose(config, undefined, undefined, {
    outsideTransport: async () => { throw new Error("Outside network disabled during benchmark."); },
  });
  process.once("disconnect", async () => {
    await server.close();
    process.exit(0);
  });
  const address = await server.app.listen({ host: "127.0.0.1", port: 0 });
  const scrape = metrics ? (await server.notes()).map(note => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean) : undefined;
  process.send!({ address, scrape });
});
