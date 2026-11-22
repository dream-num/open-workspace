import { resolve } from "node:path";
import { createCoversService } from "./server.ts";

/*
 * Starts the covers service. Its settings are its own, as an optional service's are (decision 0016):
 *
 *   PORT, HOST              where it listens: 3020 on 127.0.0.1 unless given
 *   COVERS_RENDER_PAGE      the workspace's built render page (`pnpm build:render` makes dist-render)
 *   COVERS_TOKEN            the bearer token the workspace shows (its WORKSPACE_COVERS_SERVICE_TOKEN), if any
 *   UNIVER_RENDER_BROWSER   the Chrome, Chromium or Edge to run, when it is not where the render runtime looks
 */
const renderPage = resolve(process.env.COVERS_RENDER_PAGE?.trim() || "../../dist-render");
const port = Number(process.env.PORT ?? 3020);
const host = process.env.HOST ?? "127.0.0.1";
const service = createCoversService({ renderPage, ...(process.env.COVERS_TOKEN?.trim() ? { token: process.env.COVERS_TOKEN.trim() } : {}) });
service.server.listen(port, host, () => console.log(`The covers service listens at http://${host}:${port}, drawing with the render page in ${renderPage}.`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void service.close().finally(() => process.exit(0)));
}
