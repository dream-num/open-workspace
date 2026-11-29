import { once } from "node:events";
import { localModels } from "../../../services/llm/runtime.ts";
import { serveModels } from "../../../services/llm/server.ts";

// Observe only whether the disposable fixture's known phrases reached the real private provider.
const models = await localModels(process.env.WORKSPACE_LLM_DIRECTORY!);
let hold = false, release: (() => void) | undefined;
process.on("message", message => {
  if (message === "hold-first-part") { hold = true; process.send?.("armed"); }
  if (message === "release-first-part") { hold = false; release?.(); }
});
const server = serveModels(process.env.WORKSPACE_LLM_SECRET!, { ...models,
  async chat(body, signal, onText) {
    const words = JSON.stringify(body).toLowerCase();
    const part = words.includes("briefly record the facts");
    process.send?.({ type: "request", part, reduction: words.includes("ordered notes from every part"),
      initial: words.includes("cobalt blankets"), late: words.includes("juniper wharf"),
      archive: words.includes("original packing record"),
      cargo: words.includes("solar lanterns"), update: words.includes("cedar dock"),
      unrelated: words.includes("borealis-9437") });
    if (part && hold) {
      process.send?.("first-part-held");
      await new Promise<void>(resolve => { release = resolve; });
      release = undefined;
    }
    try {
      const result = await models.chat(body, signal, onText);
      if (part || words.includes("ordered notes from every part")) {
        const marker = (value: unknown) => typeof value === "number" ? value : {
          cargo: /cobalt blankets/i.test(String(value)), late: /juniper wharf/i.test(String(value)), boilerplate: /original packing record/i.test(String(value)),
        };
        let selected;
        try {
          const output = JSON.parse(result.text);
          selected = { context: marker(output.context), latest: marker(output.latest) };
        } catch { /* The response may have been truncated. */ }
        process.send?.({ type: "part-diagnostic", status: result.finish, tokens: result.usage, selected });
      }
      return result;
    } catch (error) {
      if (part) process.send?.({ type: "part-diagnostic", status: error instanceof Error ? error.name : "failed" });
      throw error;
    }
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
