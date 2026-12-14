import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseExtension } from "../platform/core/src/extensions.ts";
import { changeExtension, checkExtensionId, extensionInstallations } from "../platform/server-core/src/extension-installation.ts";

const usage = "Usage: pnpm extensions <list|install|upgrade|enable|disable|uninstall> --data <workspace-data> [manifest.json|module-id] [current-version]";
async function run(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`${usage}\n\nManage installed workspace extensions inside a deployment's data directory.`);
    return;
  }
  const [operation, option, directory, target, expectedVersion, ...extra] = args;
  if (option !== "--data" || !directory || extra.length) throw new Error(usage);
  const data = resolve(directory);
  if (operation === "list" && !target) {
    for (const { manifest, state } of await extensionInstallations(data)) console.log(manifest.id, manifest.version, state);
    return;
  }
  if (!target) throw new Error(usage);
  let result;
  if (operation === "install" || operation === "upgrade") {
    const manifest = parseExtension(JSON.parse(await readFile(target, "utf8")));
    checkExtensionId(manifest.id, (await import("../apps/api/src/modules.ts")).installed);
    if (operation === "install" && !expectedVersion) result = await changeExtension(data, { operation, manifest });
    else if (operation === "upgrade" && expectedVersion) result = await changeExtension(data, { operation, manifest, expectedVersion });
  } else if (expectedVersion && (operation === "enable" || operation === "disable" || operation === "uninstall")) {
    if (operation === "enable") checkExtensionId(target, (await import("../apps/api/src/modules.ts")).installed);
    result = await changeExtension(data, { operation, id: target, expectedVersion });
  }
  if (!result) throw new Error(usage);
  console.log(result.manifest.id, result.manifest.version, result.state, "— restart the workspace server to apply.");
}
run(process.argv.slice(2)).catch((failure: unknown) => { console.error(failure instanceof Error ? failure.message : String(failure)); process.exitCode = 1; });
