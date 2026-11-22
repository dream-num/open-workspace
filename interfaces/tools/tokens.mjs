import { globSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = new URL("../google/tokens/", import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, source), "utf8"));
const reference = /^\{([^{}]+)\}$/;
const property = (name) => `--ow-${name.replaceAll(".", "-")}`;
const migrated = [
  "platform/client-core/src/styles.css",
  "platform/client-core/src/home/home.css",
  "platform/client-core/src/ui/ui.css",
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

/** Resolves the source sets and the theme context in the pack's declared order. */
export function readTokens(theme) {
  const resolver = read("theme.resolver.json");
  const tokens = new Map();
  for (const { $ref } of resolver.resolutionOrder) {
    const [, section, name] = $ref.split("/");
    const group = resolver[section][name];
    const sources = section === "sets" ? group.sources : group.contexts[theme ?? group.default];
    for (const source of sources) collect(read(source.$ref), tokens);
  }
  return tokens;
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
  if (type === "dimension") return dimension(value);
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
  ["on-surface", "surface-container"], ["on-surface-variant", "surface"],
  ["on-surface-variant", "surface-tonal"], ["on-surface-muted", "surface"],
  ["primary", "surface"], ["primary", "page"], ["primary", "surface-tonal"],
  ["on-primary", "primary"], ["on-primary-container", "primary-container"],
  ["on-secondary-container", "secondary-container"], ["error", "surface"],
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

export function styleProblems(css, tokens = readTokens()) {
  const available = new Set([...tokens.keys()].map(property));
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
  if (!process.exitCode) console.log(`Design tokens: ${pairs.length} text contrasts pass in light and dark.`);
}
