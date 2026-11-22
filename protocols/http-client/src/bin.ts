#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { generate, type Description } from "./generate.ts";

/*
 * `open-workspace-client <description> [--out <file>] [--runtime <module>]`: writes a typed client for the server
 * whose OpenAPI description is at <description>, a file or an address such as
 * https://workspace.example.com/workspace-api/openapi.json, for a server whose modules differ from the release's.
 */

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const [, value] = args.splice(at, 2);
  return value;
};
const out = option("--out");
const runtime = option("--runtime") ?? "@open-workspace/client/runtime";
const from = args[0];
if (!from || from === "--help") {
  process.stderr.write("open-workspace-client <description file or address> [--out <file>] [--runtime <module>]\n");
  process.exit(from ? 0 : 2);
}
const text = /^https?:\/\//.test(from) ? await fetch(from).then((response) => {
  if (!response.ok) throw new Error(`${from} answered ${response.status}.`);
  return response.text();
}) : await readFile(from, "utf8");
const module = generate(JSON.parse(text) as Description, { runtime });
if (out) await writeFile(out, module);
else process.stdout.write(module);
