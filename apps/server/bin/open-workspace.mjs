#!/usr/bin/env node
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const [command = "start"] = args;
if (command === "start" || command.startsWith("--")) {
  const { values } = parseArgs({
    args: command === "start" ? args.slice(1) : args,
    options: { data: { type: "string" }, port: { type: "string" }, "login-link": { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log("open-workspace start [--data DIRECTORY] [--port PORT] [--login-link]\nThe default address is http://127.0.0.1:3010 and data lives in ~/.open-workspace.");
  } else {
    if (!process.env.WORKSPACE_AUTH || (process.env.WORKSPACE_AUTH.trim() === "local" && values["login-link"])) {
      process.env.OPEN_WORKSPACE_LOCAL_INSTALLATION = values["login-link"] ? "login" : "first";
    }
    process.env.WORKSPACE_DATA = resolve(values.data ?? process.env.WORKSPACE_DATA ?? join(homedir(), ".open-workspace"));
    if (values.port !== undefined) {
      if (!/^\d+$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535) throw new Error("Port must be between 1 and 65535.");
      process.env.PORT = values.port;
    }
    process.env.WORKSPACE_WEB_ROOT ??= join(root, "web");
    const { readDeploymentFile } = await import("../runtime/platform/server-core/src/config/loader.js");
    const settings = readDeploymentFile(process.env.WORKSPACE_CONFIG_FILE?.trim());
    if (!Object.hasOwn(settings ?? {}, "exchange.unitRuntime")) {
      process.env.WORKSPACE_EXCHANGE_UNIT_RUNTIME ??= "in-process";
    }
    const { secretKey } = await import("../runtime/platform/server-core/src/config/secrets.js");
    secretKey(process.env.WORKSPACE_SECRET_KEY, join(process.env.WORKSPACE_DATA, "secret.key"));
    await import("../runtime/apps/api/src/main.js");
  }
} else {
  await import("../runtime/apps/cli/src/main.js");
}
