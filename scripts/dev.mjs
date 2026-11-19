// `pnpm dev`: the Vite dev server and the workspace server together, so one command gives the whole app.
// Without the workspace server the page still works, but Office import and export and file covers are off, and
// Vite logs "http proxy error … ECONNREFUSED 127.0.0.1:3010" each time the page asks whether the server is there.
import { spawn } from "node:child_process";

const run = (args) => spawn(process.execPath, args, { stdio: "inherit" });
const server = run(["--env-file-if-exists=.env.local", "--experimental-strip-types", "server/main.ts"]);
const web = run(["node_modules/vite/bin/vite.js", ...process.argv.slice(2)]);

let closing = false;
function close(code) {
  if (closing) return;
  closing = true;
  server.kill();
  web.kill();
  process.exitCode = code;
}
// The page is what this command is for: when it stops, everything stops.
web.on("exit", (code) => close(code ?? 0));
// The server may fail to start, most often because one is already running on its port. The page carries on and
// uses whichever server answers there.
server.on("exit", (code) => {
  if (!closing && code) console.error("\nThe workspace server stopped (see above). The page keeps running; start it again with `pnpm server`.\n");
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => close(0));
