// Resolves server module IDs for a comma-separated set of feature IDs (used by `pnpm start --only/--without`).
import { modulesOf } from "../apps/cli/src/installer.ts";
import { featureOf, installed } from "../apps/api/src/modules.ts";

const raw = process.argv[2] ?? "";
const chosen = new Set(raw.split(",").map((id) => id.trim()).filter(Boolean));
const entries = installed.map((module) => ({
  id: module.manifest.id,
  feature: featureOf[module.manifest.id],
  testing: module.manifest.testing,
  planned: module.manifest.state === "planned",
}));
process.stdout.write(`${JSON.stringify(modulesOf(entries, chosen))}\n`);
