import { readFile, writeFile } from "node:fs/promises";
import { defineExtension } from "@open-workspace/extension-sdk";

const source = JSON.parse(await readFile(new URL("./northstar.json", import.meta.url), "utf8"));
const manifest = defineExtension(source);
await writeFile(new URL("./workspace-extension.json", import.meta.url), JSON.stringify(manifest, null, 2) + "\n");
