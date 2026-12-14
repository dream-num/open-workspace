#!/usr/bin/env -S node --experimental-strip-types
import { homedir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";

/* Starts the command line: `pnpm ows <command>` or `pnpm cli <command>` in a copy of the repository. */

async function stdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

process.exitCode = await main(process.argv.slice(2), {
  fetch, stdin,
  stdinIsTTY: Boolean(process.stdin.isTTY),
  configDirectory: process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  cwd: process.cwd(),
  // Someone reads standard error and can type: a command that needs their approval waits for it.
  interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
}, process.env);
