import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { tiers, verifyModels } from "./models.ts";
import { recognizer } from "./recognize.ts";
import { serveOcr } from "./server.ts";

const [action, directory, executable, portText] = process.argv.slice(2);
if (action === "fetch" && directory) {
  for (const tier of tiers) await verifyModels(resolve(directory), tier, true);
} else if (action === "serve" && directory && executable && /^[1-9]\d{0,4}$/.test(portText) && Number(portText) <= 65535) {
  const binary = resolve(executable), models = resolve(directory);
  await access(binary, constants.X_OK);
  for (const tier of tiers) await verifyModels(models, tier);
  const server = serveOcr(tiers, recognizer(binary, models));
  server.listen(Number(portText), "127.0.0.1", () => console.log("OCR listening on loopback port " + portText));
} else {
  throw new Error("Use node main.ts fetch <models> or node main.ts serve <models> <qppocr> <port>.");
}
