import { globSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = new URL("../google/tokens/", import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, source), "utf8"));
const reference = /^\{([^{}]+)\}$/;
const property = (name) => `--ow-${name.replaceAll(".", "-")}`;
const migrated = [
  "interfaces/google/skin/controls.css",
  "interfaces/google/skin/shell.css",
  "interfaces/google/skin/home.css",
  "interfaces/google/skin/editor.css",
  "interfaces/google/skin/panels.css",
  "interfaces/google/skin/sharing.css",
  "interfaces/google/skin/people.css",
  "interfaces/google/skin/knowledge.css",
  "interfaces/google/skin/embed.css",
  "interfaces/google/skin/voice.css",
  "platform/client-core/src/base.css",
  "platform/client-core/src/setup/setup.css",
  "platform/client-core/src/export-import/import-wizard.css",
  "modules/office/client/collaboration.css",
  "modules/office/client/settings.css",
  "modules/office/client/translation.css",
  "modules/office/client/admin-doc-mgmt.css",
  "modules/drive/client/drive.css",
];

function collect(group, tokens, prefix = "", inheritedType) {
  const groupType = group.$type ?? inheritedType;
  for (const [name, entry] of Object.entries(group)) {
    if (name.startsWith("$")) continue;
    const path = prefix + name;
    if (Object.hasOwn(entry, "$value")) tokens.set(path, { type: entry.$type ?? groupType, value: entry.$value });
    else collect(entry, tokens, path + ".", groupType);
  }
}

/**
 * Resolves the source sets and the chosen contexts in the pack's declared order. `theme` is light or dark; `contexts`
 * names the context of any other modifier, such as `{ shape: "square" }`, each at its default when left out.
 */
export function readTokens(theme, contexts = {}) {
  const resolver = read("theme.resolver.json");
  const tokens = new Map();
  for (const { $ref } of resolver.resolutionOrder) {
    const [, section, name] = $ref.split("/");
    const group = resolver[section][name];
    const context = name === "theme" ? theme ?? group.default : contexts[name] ?? group.default;
    const sources = section === "sets" ? group.sources : group.contexts[context];
    if (!sources) throw new Error(`The ${name} modifier has no context "${context}".`);
    for (const source of sources) collect(read(source.$ref), tokens);
  }
  return tokens;
}

/**
 * The contexts a brand chooses among (U4): every modifier but the theme, with what each of its contexts sets. A
 * brand's shape and font are such contexts, so a pack decides what "square" or "serif" means for it, and the page
 * only names the one in effect (`data-shape`, `data-font` on the root element).
 */
export function brandContexts() {
  const resolver = read("theme.resolver.json");
  return Object.entries(resolver.modifiers).filter(([name]) => name !== "theme").map(([name, modifier]) => ({
    name, default: modifier.default,
    contexts: Object.entries(modifier.contexts).filter(([context]) => context !== modifier.default).map(([context, sources]) => {
      const own = new Map();
      for (const source of sources) collect(read(source.$ref), own);
      return { context, tokens: own };
    }),
  }));
}

/** The steps of the primary ramp, which a brand's color replaces. */
export const brandSteps = (tokens) => [...tokens.keys()].filter((name) => /^palette\.primary\.\d+$/.test(name));

/**
 * The colors a token set writes out that are a step of the primary ramp, alone or made transparent, without
 * referring to it: a hover tint, a switch's track. Under a brand they follow the step they were taken from.
 */
export function brandFollowers(tokens) {
  const steps = new Map(brandSteps(tokens).map((name) => [bytes(tokenValue(tokens, name).components).join(), name]));
  return [...tokens].flatMap(([name, { type, value }]) => {
    if (type !== "color" || !name.startsWith("color.") || typeof value !== "object") return [];
    const step = steps.get(bytes(value.components).join());
    return step ? [{ name, step, alpha: value.alpha }] : [];
  });
}

/** Follows aliases through the resolved context before checking their values. */
export function tokenValue(tokens, name, visited = new Set()) {
  const token = tokens.get(name);
  if (!token) throw new Error(`Unknown token "${name}".`);
  if (visited.has(name)) throw new Error(`Circular token reference at "${name}".`);
  const target = typeof token.value === "string" && reference.exec(token.value)?.[1];
  if (!target) return token.value;
  visited.add(name);
  return tokenValue(tokens, target, visited);
}

const dimension = ({ value, unit }) => `${value}${unit}`;
const bytes = (components) => components.map((channel) => Math.round(channel * 255));

function cssValue({ type, value }, name) {
  const target = typeof value === "string" && reference.exec(value)?.[1];
  if (target) return `var(${property(target)})`;
  if (type === "color") {
    const rgb = bytes(value.components);
    const hex = "#" + rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("");
    if (value.hex !== undefined && value.hex !== hex) throw new Error(`The hex fallback for "${name}" differs from its sRGB value.`);
    return value.alpha === undefined ? hex : `rgb(${rgb.join(" ")} / ${value.alpha})`;
  }
  if (type === "dimension" || type === "duration") return dimension(value);
  if (type === "cubicBezier") return `cubic-bezier(${value.join(", ")})`;
  if (type === "fontFamily") return value.map((family) => family.includes(" ") ? JSON.stringify(family) : family).join(", ");
  if (type === "shadow") {
    return value.map(({ offsetX, offsetY, blur, spread, color }) =>
      [offsetX, offsetY, blur, spread].map(dimension).concat(cssValue({ type: "color", value: color }, name)).join(" "),
    ).join(", ");
  }
  if (name === "radius.circle") return `${value}%`;
  if (type === "fontWeight" || type === "number") return String(value);
  throw new Error(`Cannot write the ${type} token "${name}" to CSS.`);
}

/** Uses the sRGB relative luminance formula in WCAG 2.2, SC 1.4.3. */
export function contrast(foreground, background) {
  const luminance = ([red, green, blue]) => {
    const linear = (channel) => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    return .2126 * linear(red) + .7152 * linear(green) + .0722 * linear(blue);
  };
  const back = bytes(background.components).map((channel) => channel / 255);
  const alpha = foreground.alpha ?? 1;
  const blended = bytes(foreground.components).map((channel, index) => channel / 255 * alpha + back[index] * (1 - alpha));
  const light = luminance(blended);
  const dark = luminance(back);
  return (Math.max(light, dark) + .05) / (Math.min(light, dark) + .05);
}

const pairs = [
  ["on-surface", "page"], ["on-surface", "surface"], ["on-surface", "surface-tonal"],
  ["on-surface", "surface-container"], ["on-surface", "surface-container-lowest"],
  ["on-surface", "surface-container-low"], ["on-surface", "surface-container-high"],
  ["on-surface", "surface-container-highest"], ["on-surface-variant", "surface"],
  ["on-surface-variant", "surface-tonal"], ["on-surface-variant", "surface-container-low"],
  ["on-surface-variant", "surface-container"], ["on-surface-variant", "surface-container-high"],
  ["on-surface-variant", "surface-container-highest"],
  ["on-surface-muted", "surface"],
  ["primary", "surface"], ["primary", "page"], ["primary", "surface-tonal"],
  ["on-primary", "primary"], ["on-primary-container", "primary-container"],
  ["secondary", "surface"], ["on-secondary", "secondary"],
  ["on-secondary-container", "secondary-container"],
  ["success", "surface"], ["on-success", "success"], ["on-success-container", "success-container"],
  ["warning", "surface"], ["on-warning", "warning"], ["on-warning-container", "warning-container"],
  ["tertiary", "surface"], ["on-tertiary-container", "tertiary-container"],
  ["error", "surface"], ["on-error", "error"],
  ["on-error-container", "error-container"], ["on-inverse-surface", "inverse-surface"],
  ["settings-detail", "page"], ["settings-detail", "surface"],
  ["on-paper-tab", "paper-tab"], ["inverse-primary", "inverse-surface"],
  ["on-preview-stage", "preview-stage"], ["on-preview-stage", "preview-control"],
  ["on-preview-stage-variant", "preview-stage"], ["preview-document-text", "paper"],
  ["preview-document-muted", "paper"], ["preview-document-link", "paper"],
];

export function lowContrast(tokens) {
  return pairs.flatMap(([foreground, background]) => {
    const ratio = contrast(tokenValue(tokens, `color.${foreground}`), tokenValue(tokens, `color.${background}`));
    return ratio < 4.5 ? [{ foreground, background, ratio }] : [];
  });
}

/** Finds retired variables in first-party CSS, including module styles outside the four U1 sheets. */
export function retiredStyleProblems(root) {
  const files = globSync("{apps,connectors,engines,interfaces,modules,packages,platform,protocols,services}/**/*.css", {
    cwd: root,
    exclude: (path) => ["node_modules", "dist", "build", "coverage"].includes(basename(path)),
  });
  return files.flatMap((file) => {
    const css = readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const names = new Set(css.match(/--g-[\w-]+/g) ?? []);
    return [...names].map((name) => `${file}: retired token ${name}`);
  });
}

/** Runtime shell geometry custom properties declared in `platform/client-core/src/base.css` (U6). */
export const SHELL_LAYOUT_VARS = new Set([
  "--ow-frame-top",
  "--ow-frame-start",
  "--ow-frame-height",
  "--ow-sidebar-width",
  "--ow-aside-width",
]);

export function styleProblems(css, tokens = readTokens()) {
  const available = new Set([...[...tokens.keys()].map(property), ...SHELL_LAYOUT_VARS]);
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const missing = [...new Set([...source.matchAll(/var\((--ow-[\w-]+)/g)].map(([, name]) => name))]
    .filter((name) => !available.has(name)).map((name) => `unknown token ${name}`);
  // An attribute selector may identify authored content, such as a white palette swatch.
  const declarations = source.replace(/\[[^\]{}]*\](?=[^{}]*\{)/g, "");
  const colors = declarations.match(/#[\da-f]{3,8}\b|\b(?:rgba?|hsla?)\(/gi) ?? [];
  const radii = source.match(/\bborder-radius:\s*(?:0\s+)*\d+(?:px|rem|%)/gi) ?? [];
  const fonts = source.match(/\bfont-(?:family|weight):\s*(?!\s|var\(|inherit|normal)[^;]+|\bfont(?:-size)?:\s*(?:\d+\s+)?\d+(?:px|rem)/gi) ?? [];
  const heights = [...source.matchAll(/\b(?:min-)?height:\s*(\d+)px\b/g)]
    .filter(([, size]) => available.has(`--ow-control-height-${size}`)).map(([declaration]) => declaration);
  const literal = new Set([...colors, ...radii, ...fonts, ...heights]);
  return [...missing, ...[...literal].map((value) => `use a token for "${value}"`)];
}

/** Every modifier of the token set with its contexts, as a pack lists them in its `tokens.contexts`. */
export function tokenContexts() {
  const resolver = read("theme.resolver.json");
  return Object.fromEntries(Object.entries(resolver.modifiers).map(([name, modifier]) => [name, Object.keys(modifier.contexts)]));
}

export function stylesheet(light = readTokens("light"), dark = readTokens("dark")) {
  const blocks = [];
  for (const [theme, tokens] of [["light", light], ["dark", dark]]) {
    const selector = theme === "light" ? ":root" : ':root[data-theme="dark"]';
    const lines = [`${selector} {`, `  color-scheme: ${theme};`];
    for (const [name, token] of tokens) {
      tokenValue(tokens, name);
      const value = cssValue(token, name);
      const defaultToken = light.get(name);
      if (theme === "dark" && defaultToken && value === cssValue(defaultToken, name)) continue;
      lines.push(`  ${property(name)}: ${value};`);
    }
    lines.push("}");
    blocks.push(lines.join("\n"));
  }
  // A brand's color is written over the primary ramp while the page runs. What a context took from the ramp as a
  // literal follows it then, and only then: a page without a brand keeps the values above as they are.
  for (const [theme, tokens] of [["light", light], ["dark", dark]]) {
    const followers = brandFollowers(tokens);
    if (!followers.length) continue;
    const selector = theme === "light" ? ':root[data-brand-color]:not([data-theme="dark"])' : ':root[data-brand-color][data-theme="dark"]';
    blocks.push([`${selector} {`, ...followers.map(({ name, step, alpha }) => alpha === undefined
      ? `  ${property(name)}: var(${property(step)});`
      : `  ${property(name)}: color-mix(in srgb, var(${property(step)}) ${+(alpha * 100).toFixed(2)}%, transparent);`), "}"].join("\n"));
  }
  // The contexts a brand chooses among, each named on the root element.
  for (const { name: modifier, contexts } of brandContexts()) {
    for (const { context, tokens } of contexts) {
      for (const name of tokens.keys()) if (!light.has(name)) throw new Error(`The ${modifier} context "${context}" sets "${name}", which the token set does not have.`);
      blocks.push([`:root[data-${modifier}="${context}"] {`, ...[...tokens].map(([name, token]) => `  ${property(name)}: ${cssValue(token, name)};`), "}"].join("\n"));
    }
  }
  return "/* Generated by node interfaces/tools/tokens.mjs --write. Edit tokens/ instead. */\n" + blocks.join("\n\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = new URL("../google/tokens.css", import.meta.url);
  const css = stylesheet();
  if (process.argv.includes("--write")) writeFileSync(output, css);
  if (readFileSync(output, "utf8").replaceAll("\r\n", "\n") !== css) {
    throw new Error("The interface tokens are out of date. Run node interfaces/tools/tokens.mjs --write.");
  }
  for (const theme of ["light", "dark"]) {
    for (const { foreground, background, ratio } of lowContrast(readTokens(theme))) {
      console.error(`${theme}: ${foreground} on ${background} is ${ratio.toFixed(2)}:1, expected at least 4.5:1.`);
      process.exitCode = 1;
    }
  }
  for (const problem of retiredStyleProblems(fileURLToPath(new URL("../../", import.meta.url)))) {
    console.error(problem);
    process.exitCode = 1;
  }
  for (const file of migrated) {
    const problems = styleProblems(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"));
    if (!problems.length) continue;
    console.error(`${file}:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
  }
  // The pack names the contexts its token set has (U2); they are the resolver's.
  const { tokens } = await import("../google/tokens.ts");
  if (JSON.stringify(tokens.contexts) !== JSON.stringify(tokenContexts())) {
    console.error(`interfaces/google/tokens.ts lists the token contexts ${JSON.stringify(tokens.contexts)}; the token set has ${JSON.stringify(tokenContexts())}.`);
    process.exitCode = 1;
  }
  if (!process.exitCode) console.log(`Design tokens: ${pairs.length} text contrasts pass in light and dark.`);
}
