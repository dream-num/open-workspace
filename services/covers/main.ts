import { resolve } from "node:path";
import { UNIVER_LICENSE as BROWSER_LICENSE } from "@open-workspace/core/license";
import { heicDecoderFrom } from "./heic.ts";
import { pictureLimitsFrom } from "./pictures.ts";
import { serveCovers } from "./server.ts";

const app = serveCovers({
  pageRoot: process.env.WORKSPACE_RENDER_PAGE ?? resolve(import.meta.dirname, "../../dist-render"),
  license: process.env.VITE_UNIVER_LICENSE?.trim() || BROWSER_LICENSE,
  pictures: { ...pictureLimitsFrom(process.env), heic: heicDecoderFrom(process.env) },
});
await app.listen({ host: process.env.HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? 3020) });
process.once("SIGTERM", () => { void app.close(); });
process.once("SIGINT", () => { void app.close(); });
