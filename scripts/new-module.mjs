// Makes the place of a module: its plan, its server side and its app, each a package that registers itself
// (scripts/modules.mjs), so that the module's first work package starts by filling it in rather than by wiring it up.
//
//   pnpm new:module <id> [--server] [--client "<App name>"] [--planned] [--order <n>] [--icon <Icon>] [--color <#hex>]
//                         [--name "<Feature name>"] [--description "<what it does>"] [--zh-name "<name in Chinese>"] [--zh-description "<description in Chinese>"]
//
// It also writes modules/<id>/module.json, the module as a feature chosen at install (scripts/features.mjs): its name
// (the app's, or --name), what it does and its order. Mark it `"core": true` there, or list `"requires"`, by hand.
//
// `--planned` makes both sides planned: the server lists the module and does not start it, and the launcher shows the
// app greyed, with a page that says what it will do (platform/client-core/src/home/PlannedApp.tsx). Without it the
// server side starts and reports itself ready, and the app's page is the module's to write. Files that exist are
// left as they are. Run `pnpm install` afterwards to link the new packages.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log([
    "Usage: pnpm new:module <id> [--server] [--client \"<App name>\"] [options]",
    "",
    "Scaffold a new workspace module under modules/<id>/ with package manifests and docs.",
    "",
    "Options:",
    "  --server                     Create modules/<id>/server/ package",
    "  --client \"<App name>\"        Create modules/<id>/client/ package with display title",
    "  --planned                    Mark both sides as planned stubs",
    "  --order <n>                  Launcher/feature sort order (default: 100)",
    "  --icon <Icon>                Material Symbol icon name from scripts/icons.mjs",
    "  --color <#hex>               App brand color (default: #1a73e8)",
    "  --name \"<Feature name>\"      Feature display name for module.json",
    "  --description \"<text>\"       One-sentence feature description",
    "  --zh-name \"<name>\"           Simplified Chinese feature name",
    "  --zh-description \"<text>\"    Simplified Chinese feature description",
  ].join("\n"));
  process.exit(0);
}
const id = args.find((arg) => !arg.startsWith("--") && !args[args.indexOf(arg) - 1]?.match(/^--(client|order|icon|color|name|description|zh-name|zh-description|root)$/));
const option = (name) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const flag = (name) => args.includes(`--${name}`);
const base = option("root") ?? root;

if (!id || !/^[a-z][a-z0-9]*$/.test(id)) {
  console.error("Name the module by its id, lowercase letters and digits: pnpm new:module calendar --server --client Calendar");
  process.exit(1);
}
const planned = flag("planned");
const appName = option("client");
const server = flag("server");
if (!server && !appName) {
  console.error("Say which sides to make: --server, --client \"<App name>\", or both.");
  process.exit(1);
}
const order = Number(option("order") ?? 100);
const camel = id;
const dir = join(base, "modules", id);
const readme = existsSync(join(dir, "README.md")) ? readFileSync(join(dir, "README.md"), "utf8") : "";
// The module's purpose: what --description says, or else the first paragraph of its plan.
const purpose = option("description") ?? readme.split("\n\n")[1]?.replace(/\s+/g, " ").trim() ?? `${id[0].toUpperCase()}${id.slice(1)}.`;
const firstSentence = purpose.split(/(?<=\.)\s/)[0];
const made = [];

function write(file, text) {
  const path = join(dir, file);
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  made.push(`modules/${id}/${file}`);
}
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

// The plan, for a module that has none yet.
write("README.md", `# ${id[0].toUpperCase()}${id.slice(1)}\n\n${purpose}\n\nTechnical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).\n\n| | |\n| --- | --- |\n| Work packages | |\n| Requirements | |\n| Depends on | \`platform/server-core\` |\n| Today | Its place: ${[server && "`server/`", appName && "`client/`"].filter(Boolean).join(" and ")}${planned ? ", planned" : ""}. |\n\n## Owns\n\n## Offers to others\n\n## Plan\n\n| Step | Delivers | State |\n| --- | --- | --- |\n\nSet a step's state here when it is merged (\`planned\`, \`in progress\`, \`done\`), and keep the "Today" line true.\n`);
write("DESIGN.md", `# ${id[0].toUpperCase()}${id.slice(1)}: technical design\n\nHow this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.\n\n## Shape\n\n## Contracts\n\n## Data\n\n## How it works\n\n## Open\n`);
write("PLAN.md", `# ${id[0].toUpperCase()}${id.slice(1)}: implementation plan\n\nHow the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.\n\n## Every step\n\n- Ends with \`pnpm verify\` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.\n`);

// The module as a feature people choose at install (scripts/features.mjs).
const title = appName ?? option("name") ?? `${id[0].toUpperCase()}${id.slice(1)}`;
const translation = { ...(option("zh-name") ? { name: option("zh-name") } : {}), ...(option("zh-description") ? { description: option("zh-description") } : {}) };
write("module.json", json({
  name: title, description: firstSentence, order,
  ...(Object.keys(translation).length ? { translations: { "zh-CN": translation } } : {}),
}));

if (server) {
  write("server/package.json", json({
    name: `@open-workspace/${id}-server`, version: "0.0.0", license: "Apache-2.0", private: true, type: "module", description: `${id[0].toUpperCase()}${id.slice(1)} on the server`,
    exports: { ".": "./index.ts" },
    dependencies: { "@open-workspace/core": "workspace:*", "@open-workspace/server-core": "workspace:*" },
    openWorkspace: { server: [{ export: camel, order }] },
  }));
  write("server/index.ts", planned ? `import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * ${firstSentence}
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes \`state\`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes \`start\`.
 */
export const ${camel}: ServerModule = {
  manifest: { id: "${id}", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("${id} is planned and not built yet.");
  },
};
` : `import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * ${firstSentence}
 */
export const ${camel}: ServerModule = {
  manifest: { id: "${id}", version: "0.1.0", platform: PLATFORM_API },
  start() {
    return { status: () => ({ ready: true }) };
  },
};
`);
}

if (appName) {
  const icon = option("icon") ?? "Settings";
  // The icons the page has are the ones scripts/icons.mjs writes; a new one is added there first.
  const icons = join(base, "platform/client-core/src/ui/icons/index.ts");
  if (existsSync(icons) && !new RegExp(`export \\{ ${icon} \\}`).test(readFileSync(icons, "utf8"))) {
    console.error(`The page has no icon named ${icon}. Add it to the map in scripts/icons.mjs, run \`node scripts/icons.mjs\`, and make the module again.`);
    process.exit(1);
  }
  const color = option("color") ?? "#1a73e8";
  write("client/package.json", json({
    name: `@open-workspace/${id}-client`, version: "0.0.0", license: "Apache-2.0", private: true, type: "module", description: `${appName} in the page`,
    exports: { ".": "./manifest.tsx" },
    dependencies: { "@open-workspace/client-core": "workspace:*", "@open-workspace/core": "workspace:*", "@open-workspace/intl": "workspace:*" },
    openWorkspace: { client: [{ export: camel, order }] },
  }));
  write("client/manifest.tsx", `import type { AppManifest } from "@open-workspace/client-core/apps";
import { ${planned ? "PlannedApp" : "FileAppHome"} } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { ${icon} } from "@open-workspace/client-core/ui/icons";

registerMessages("${id}", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * ${appName}: ${firstSentence}${planned ? `
 * Planned: the launcher shows it greyed and its page says what it will do, until its first work package writes
 * the app's page and removes \`state\`.` : ""}
 */
export const ${camel}: AppManifest = {
  id: "${id}",
  name: ${JSON.stringify(appName)},
  color: "${color}",
  icon: ${icon},${planned ? `
  state: "planned",
  description: ${JSON.stringify(firstSentence)},
  Page: PlannedApp,` : `
  Page: FileAppHome,`}
};
`);
  write("client/messages.ts", `// ${appName}'s messages in English, their source (ICU MessageFormat).\nexport default {\n} satisfies Record<string, string>;\n`);
  const chinese = {};
  if (option("zh-name")) chinese[`${id}.app.${id}.name`] = option("zh-name");
  if (option("zh-description") && planned) chinese[`${id}.app.${id}.description`] = option("zh-description");
  write("client/messages.zh-CN.ts", `// ${appName}'s messages in Simplified Chinese.\nexport default {\n${Object.entries(chinese).sort().map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},\n`).join("")}} satisfies Record<string, string>;\n`);
  write("client/messages.test.ts", `import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("${appName}'s Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate texts whose English is kept in code: the app's name and what it does.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^${id}\\.(app|kind|template|menu)\\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
`);
  if (!readFileSync(join(dir, "client/messages.zh-CN.ts"), "utf8").includes(`"${id}.app.${id}.name"`)) console.warn(`Add the Chinese of "${appName}" to modules/${id}/client/messages.zh-CN.ts as "${id}.app.${id}.name".`);
}

// The plan's "Today" line says where the module's place is, from what is on disk, so that making the second side
// later corrects it.
const readmePath = join(dir, "README.md");
const plan = readFileSync(readmePath, "utf8");
const today = /^\| Today \| (.*) \|$/m.exec(plan);
const isPlanned = (file) => existsSync(join(dir, file)) && /state: "planned"/.test(readFileSync(join(dir, file), "utf8"));
const sides = [
  existsSync(join(dir, "server")) && `\`server/\`${isPlanned("server/index.ts") ? ", listed by the server and not started" : ""}`,
  existsSync(join(dir, "client")) && `\`client/\`${isPlanned("client/manifest.tsx") ? ", greyed in the launcher with a page that says what is coming" : ""}`,
].filter(Boolean).join("; ");
const PLACE = /Its place only \(`pnpm new:module`\): [^|]*?\.(?= |$)/;
if (today && (PLACE.test(today[1]) || !/pnpm new:module/.test(today[1]))) {
  const place = `Its place only (\`pnpm new:module\`): ${sides}.`;
  // "Nothing." stays true of the module's work: its place is all that exists.
  const line = PLACE.test(today[1]) ? today[1].replace(PLACE, place) : [place, today[1].replace(/^Nothing\.\s*/, "")].filter(Boolean).join(" ");
  if (line !== today[1]) {
    writeFileSync(readmePath, plan.replace(today[0], `| Today | ${line} |`));
    made.push(`modules/${id}/README.md (its "Today" line)`);
  }
}

if (base === root) execFileSync(process.execPath, [join(root, "scripts/modules.mjs")], { stdio: "inherit" });
console.log(made.length ? `Made:\n  ${made.join("\n  ")}\nRun \`pnpm install\` to link the new packages.` : `modules/${id} has every part already.`);
