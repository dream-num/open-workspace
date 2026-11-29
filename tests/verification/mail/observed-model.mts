import { once } from "node:events";
import { localModels } from "../../../services/llm/runtime.ts";
import { serveModels } from "../../../services/llm/server.ts";

// Observe only whether the disposable fixture's known phrases reached the real private provider.
const models = await localModels(process.env.WORKSPACE_LLM_DIRECTORY!);
const server = serveModels(process.env.WORKSPACE_LLM_SECRET!, { ...models,
  async chat(body, signal, onText) {
    const words = JSON.stringify(body.messages).toLowerCase();
    process.send?.({ type: "request", cargo: words.includes("solar lanterns"), update: words.includes("cedar dock"),
      unrelated: words.includes("borealis-9437"), oversized: words.includes("amber-6842") });
    return models.chat(body, signal, onText);
  },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("The private model did not get a port.");
process.send?.({ type: "ready", port: address.port });
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await models.close();
  if (process.connected) process.disconnect();
}
process.once("disconnect", stop);
process.once("SIGTERM", stop);
