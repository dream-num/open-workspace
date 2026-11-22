// Loaded only for the explicit transport diagnostic on the separate release process.
import { traceProviderSends } from "./chat-load-stages.mts";
const trace = traceProviderSends(new URL(process.env.WORKSPACE_CHAT_MATRIX_URL!));
process.on("message", message => {
  if (message === "cat27-timings") process.send?.({ type: "cat27-timings", entries: [...trace.times] });
});
