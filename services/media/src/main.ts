import { ConfigError, readConfig } from "./config.ts";
import { Rooms } from "./rooms.ts";
import { serve } from "./server.ts";

/*
 * The media service of Open Workspace's calls (services/media; decision 0016): started on its own, beside the
 * workspace or on a machine of its own, and reached by the workspace at WORKSPACE_RTC_MEDIA_URL. It prints one line of
 * JSON once it listens, with the port, for whatever started it.
 */
const log = (message: string) => process.stderr.write(`${new Date().toISOString()} ${message}\n`);
try {
  const config = readConfig(process.env);
  const rooms = new Rooms(config, log);
  await rooms.start();
  const server = serve(config, rooms, log);
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : config.port;
    process.stdout.write(`${JSON.stringify({ listening: true, port, node: rooms.node, version: rooms.version, workers: config.workers })}\n`);
  });
  const stop = () => { server.close(); rooms.close(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (error) {
  if (error instanceof ConfigError) {
    log(error.message);
    process.exit(2);
  }
  throw error;
}
