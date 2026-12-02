// `pnpm dev`: the workspace server and the Vite dev server together, so one command gives the whole app.
// Without the workspace server the page still works, but Office import and export and file covers are off, and
// Vite logs "http proxy error … ECONNREFUSED 127.0.0.1:3010" each time the page asks whether the server is there.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeModuleLists } from "./modules.mjs";

// The lists of modules follow the modules and this copy's features, which may have changed since `pnpm install`.
writeModuleLists(fileURLToPath(new URL("..", import.meta.url)), { quiet: true, mode: process.env.NODE_ENV ?? "development" });

const node = (args, stdio = "inherit") => spawn(process.execPath, args, { stdio });
// The fourth channel is how the server says that it listens.
const server = node(["--env-file-if-exists=.env.local", "--experimental-strip-types", "apps/api/src/main.ts"], ["inherit", "inherit", "inherit", "ipc"]);
let web;

let closing = false;
function close(code) {
  if (closing) return;
  closing = true;
  server.kill();
  web?.kill();
  process.exitCode = code;
}

// The page starts after the server listens. Started together, a tab that is still open asks for the server
// before its port is open, and Vite logs a proxy error that looks like a failure.
function start() {
  if (web || closing) return;
  web = node(["node_modules/vite/bin/vite.js", ...process.argv.slice(2)]);
  // The page is what this command is for: when it stops, everything stops.
  web.on("exit", (code) => close(code ?? 0));
}
server.once("message", start);
// A server that is slow to start does not hold the page back for long.
setTimeout(start, 5000);
// The server may fail to start, most often because one is already running on its port. The page carries on and
// uses whichever server answers there.
server.on("exit", (code) => {
  if (!closing && code) console.error("\nThe workspace server is not running from this command (see above). The page uses whichever server answers on its port; `pnpm serve` starts one on its own.\n");
  start();
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => close(0));
