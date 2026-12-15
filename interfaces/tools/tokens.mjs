import { existsSync, globSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const interfacesRoot = new URL("../", import.meta.url);
const packSource = (pack = "google") => new URL(`../${pack}/tokens/`, import.meta.url);
const readPackFile = (pack, path) => JSON.parse(readFileSync(new URL(path, packSource(pack)), "utf8"));
const reference = /^\{([^{}]+)\}$/;
const property = (name) => `--ow-${name.replaceAll(".", "-")}`;
const sharedMigrated = [
  "platform/client-core/src/base.css",
  "platform/client-core/src/setup/setup.css",
  "platform/client-core/src/export-import/import-wizard.css",
  "modules/office/client/collaboration.css",
  "modules/office/client/settings.css",
  "modules/office/client/translation.css",
  "modules/office/client/admin-doc-mgmt.css",
  "modules/drive/client/drive.css",
];

/** Discovers every interface pack under `interfaces/` that declares a DTCG token resolver. */
export function listPacks() {
  return readdirSync(interfacesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(new URL(`${entry.name}/tokens/theme.resolver.json`, interfacesRoot)))
    .map((entry) => entry.name)
    .sort();
}

function resolveSourceRef(pack, ref, theme) {
  if (theme === "dark" && ref.endsWith(".tokens.json")) {
    const darkRef = ref.replace(/\.tokens\.json$/, ".dark.tokens.json");
    if (existsSync(new URL(darkRef, packSource(pack)))) return darkRef;
  }
  return ref;
}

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
 * names the context of any other modifier, such as `{ shape: "square", palette: "slate" }`, each at its default when
 * left out.
 */
export function readTokens(theme, contexts = {}, pack = "google") {
  const resolver = readPackFile(pack, "theme.resolver.json");
  const resolvedTheme = theme ?? resolver.modifiers.theme.default;
  const tokens = new Map();
  for (const { $ref } of resolver.resolutionOrder) {
    const [, section, name] = $ref.split("/");
    const group = resolver[section][name];
    const context = name === "theme" ? resolvedTheme : contexts[name] ?? group.default;
    const sources = section === "sets" ? group.sources : group.contexts[context];
    if (!sources) throw new Error(`The ${name} modifier has no context "${context}" in pack "${pack}".`);
    for (const source of sources) {
      const ref = name === "theme" ? source.$ref : resolveSourceRef(pack, source.$ref, resolvedTheme);
      collect(readPackFile(pack, ref), tokens);
    }
  }
  return tokens;
}

/**
 * Curated palettes declared by a pack's `palette` modifier (beyond the default palette already in `light`/`dark`),
 * with both light and dark overrides resolved from pure DTCG JSON files.
 */
export function paletteContexts(pack = "google") {
  const resolver = readPackFile(pack, "theme.resolver.json");
  const modifier = resolver.modifiers.palette;
  if (!modifier) return [];
  return Object.entries(modifier.contexts)
    .filter(([context]) => context !== modifier.default)
    .map(([context, sources]) => {
      const light = new Map();
      const dark = new Map();
      for (const source of sources) {
        collect(readPackFile(pack, source.$ref), light);
        collect(readPackFile(pack, resolveSourceRef(pack, source.$ref, "dark")), dark);
      }
      return { context, light, dark };
    });
}

/**
 * The contexts a brand chooses among (U4): every modifier except `theme` and `palette`, with what each of its contexts
 * sets. A brand's shape and font are such contexts, so a pack decides what "square" or "serif" means for it, and the
 * page only names the one in effect (`data-shape`, `data-font` on the root element).
 */
export function brandContexts(pack = "google") {
  const resolver = readPackFile(pack, "theme.resolver.json");
  return Object.entries(resolver.modifiers)
    .filter(([name]) => name !== "theme" && name !== "palette")
    .map(([name, modifier]) => ({
      name,
      default: modifier.default,
      contexts: Object.entries(modifier.contexts)
        .filter(([context]) => context !== modifier.default)
        .map(([context, sources]) => {
          const own = new Map();
          for (const source of sources) collect(readPackFile(pack, source.$ref), own);
          return { context, tokens: own };
        }),
    }));
}

/** Whether a pack paints its outer chrome with a tinted surface distinct from the content page (such as Slack). */
export function hasTintedChrome(tokens) {
  const chrome = tokens.get("color.chrome");
  if (!chrome || chrome.value === "{color.page}") return false;
  const chromeColor = tokenValue(tokens, "color.chrome");
  const pageColor = tokenValue(tokens, "color.page");
  return bytes(chromeColor.components).join() !== bytes(pageColor.components).join();
}

/** Applies a brand primary ramp onto a resolved token map, including dark-step chrome bindings for tinted-chrome packs. */
export function applyBrand(tokens, ramp, theme = "light") {
  const next = new Map(tokens);
  for (const [step, hex] of Object.entries(ramp)) {
    const components = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
    next.set(`palette.primary.${step}`, { type: "color", value: { colorSpace: "srgb", components, hex } });
  }
  if (hasTintedChrome(tokens)) {
    next.set("color.chrome", { type: "color", value: "{palette.primary.900}" });
    next.set("color.on-chrome", { type: "color", value: "{palette.neutral.0}" });
    next.set("color.chrome-container", { type: "color", value: "{palette.primary.800}" });
    next.set("color.on-chrome-container", { type: "color", value: "{palette.primary.50}" });
    next.set("color.chrome-selected", { type: "color", value: theme === "dark" ? "{palette.primary.700}" : "{palette.primary.100}" });
    next.set("color.on-chrome-selected", { type: "color", value: theme === "dark" ? "{palette.neutral.0}" : "{palette.primary.900}" });
  }
  return next;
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
  ["on-surface", "page"], ["on-surface", "surface"], ["on-surface", "content"], ["on-surface", "card"], ["on-surface", "surface-tonal"],
  ["on-surface", "surface-container"], ["on-surface", "surface-container-lowest"],
  ["on-surface", "surface-container-low"], ["on-surface", "surface-container-high"],
  ["on-surface", "surface-container-highest"], ["on-surface-variant", "surface"], ["on-surface-variant", "content"], ["on-surface-variant", "card"],
  ["on-surface-variant", "surface-tonal"], ["on-surface-variant", "surface-container-low"],
  ["on-surface-variant", "surface-container"], ["on-surface-variant", "surface-container-high"],
  ["on-surface-variant", "surface-container-highest"],
  ["on-surface-muted", "surface"],
  ["primary", "surface"], ["primary", "page"], ["primary", "content"], ["primary", "card"], ["primary", "surface-tonal"],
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
  ["on-chrome", "chrome"], ["on-chrome-container", "chrome-container"],
  ["on-chrome-selected", "chrome-selected"],
];

export function lowContrast(tokens) {
  return pairs.flatMap(([foreground, background]) => {
    const ratio = contrast(tokenValue(tokens, `color.${foreground}`), tokenValue(tokens, `color.${background}`));
    return ratio < 4.5 ? [{ foreground, background, ratio }] : [];
  });
}

/** Check the pairs people actually put together, including module CSS outside the migrated sheets.
 * Only flat, same-rule token declarations have a known background here. Inheritance, translucent
 * surfaces and overrides across cascade layers need a rendered-page check. */
export function declaredColorPairs(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const result = [];
  for (const [, selector, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selector.split(",").every(part => /:disabled\s*\)?\s*$/.test(part) && !part.includes(":not(:disabled"))) continue;
    let foreground, background;
    for (const [, name, value] of body.matchAll(/(?:^|;)\s*(color|background(?:-color)?)\s*:\s*([^;]+)/gi)) {
      const token = /^var\(\s*(--ow-(?:color|palette)-[\w-]+)\s*\)\s*(?:!important\s*)?$/.exec(value)?.[1];
      if (name.toLowerCase() === "color") foreground = token;
      else background = token;
    }
    if (foreground && background) result.push({ selector: selector.trim(), foreground, background });
  }
  return result;
}

export function declaredContrastProblems(declarations, tokens, theme) {
  const colors = new Map();
  for (const [key, entry] of tokens) {
    if (entry.type === "color") colors.set(property(key), tokenValue(tokens, key));
  }
  const problems = [];
  for (const { file, selector, foreground, background } of declarations) {
    // A theme-specific rule cannot override the opposite theme.
    if (theme && selector.split(",").every(part => {
      const scope = /^\s*:root\[data-theme=["']?(dark|light)["']?\]/.exec(part);
      return scope && scope[1] !== theme;
    })) continue;
    const front = colors.get(foreground);
    const back = colors.get(background);
    if (!front || !back) {
      problems.push(`${file} ${selector}: unknown token ${!front ? foreground : background}`);
      continue;
    }
    if ((back.alpha ?? 1) < 1) continue;
    const ratio = contrast(front, back);
    if (ratio < 4.5) problems.push(`${file} ${selector}: ${foreground} on ${background} is ${ratio.toFixed(2)}:1, expected at least 4.5:1.`);
  }
  return problems;
}

function styleFiles(root) {
  return globSync("{apps,connectors,engines,interfaces,modules,packages,platform,protocols,services}/**/*.css", {
    cwd: root,
    exclude: (path) => ["node_modules", "dist", "build", "coverage"].includes(basename(path)),
  }).map(file => file.split(sep).join("/"));
}

/** Finds retired variables in first-party CSS, including module styles outside the four U1 sheets. */
export function retiredStyleProblems(root) {
  return styleFiles(root).flatMap((file) => {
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
export function tokenContexts(pack = "google") {
  const resolver = readPackFile(pack, "theme.resolver.json");
  return Object.fromEntries(Object.entries(resolver.modifiers).map(([name, modifier]) => [name, Object.keys(modifier.contexts)]));
}

export function stylesheet(light, dark, pack = "google") {
  const lightTokens = light ?? readTokens("light", {}, pack);
  const darkTokens = dark ?? readTokens("dark", {}, pack);
  const blocks = [];
  for (const [theme, tokens] of [["light", lightTokens], ["dark", darkTokens]]) {
    const selector = theme === "light" ? ":root" : ':root[data-theme="dark"]';
    const lines = [`${selector} {`, `  color-scheme: ${theme};`];
    for (const [name, token] of tokens) {
      tokenValue(tokens, name);
      const value = cssValue(token, name);
      const defaultToken = lightTokens.get(name);
      if (theme === "dark" && defaultToken && value === cssValue(defaultToken, name)) continue;
      lines.push(`  ${property(name)}: ${value};`);
    }
    lines.push("}");
    blocks.push(lines.join("\n"));
  }
  // Curated palettes (e.g. Slack blue/slate/emerald/plum) emitted before [data-brand-color] so an explicit org brand
  // color still guarantees >= 4.5:1 chrome contrast across the full color wheel.
  for (const { context, light: pLight, dark: pDark } of paletteContexts(pack)) {
    for (const name of pLight.keys()) if (!lightTokens.has(name)) throw new Error(`The palette "${context}" in pack "${pack}" sets "${name}", which the token set does not have.`);
    blocks.push([`:root[data-palette="${context}"] {`, ...[...pLight].map(([name, token]) => `  ${property(name)}: ${cssValue(token, name)};`), "}"].join("\n"));
    if (pDark.size) {
      for (const name of pDark.keys()) if (!lightTokens.has(name)) throw new Error(`The dark palette "${context}" in pack "${pack}" sets "${name}", which the token set does not have.`);
      blocks.push([`:root[data-theme="dark"][data-palette="${context}"] {`, ...[...pDark].map(([name, token]) => `  ${property(name)}: ${cssValue(token, name)};`), "}"].join("\n"));
    }
  }
  // A brand's color is written over the primary ramp while the page runs. What a context took from the ramp as a
  // literal follows it then, and only then: a page without a brand keeps the values above as they are.
  const tintedChrome = hasTintedChrome(lightTokens);
  for (const [theme, tokens] of [["light", lightTokens], ["dark", darkTokens]]) {
    const followers = brandFollowers(tokens);
    const chromeLines = tintedChrome ? [
      "  --ow-color-chrome: var(--ow-palette-primary-900);",
      "  --ow-color-on-chrome: var(--ow-palette-neutral-0);",
      "  --ow-color-chrome-container: var(--ow-palette-primary-800);",
      "  --ow-color-on-chrome-container: var(--ow-palette-primary-50);",
      theme === "dark"
        ? "  --ow-color-chrome-selected: var(--ow-palette-primary-700);"
        : "  --ow-color-chrome-selected: var(--ow-palette-primary-100);",
      theme === "dark"
        ? "  --ow-color-on-chrome-selected: var(--ow-palette-neutral-0);"
        : "  --ow-color-on-chrome-selected: var(--ow-palette-primary-900);",
      "  --ow-color-chrome-hover: color-mix(in srgb, var(--ow-palette-neutral-0) 12%, transparent);",
    ] : [];
    if (!followers.length && !chromeLines.length) continue;
    const selector = theme === "light" ? ':root[data-brand-color]:not([data-theme="dark"])' : ':root[data-brand-color][data-theme="dark"]';
    blocks.push([
      `${selector} {`,
      ...followers.map(({ name, step, alpha }) => alpha === undefined
        ? `  ${property(name)}: var(${property(step)});`
        : `  ${property(name)}: color-mix(in srgb, var(${property(step)}) ${+(alpha * 100).toFixed(2)}%, transparent);`),
      ...chromeLines,
      "}",
    ].join("\n"));
  }
  // The contexts a brand chooses among, each named on the root element.
  for (const { name: modifier, contexts } of brandContexts(pack)) {
    for (const { context, tokens } of contexts) {
      for (const name of tokens.keys()) if (!lightTokens.has(name)) throw new Error(`The ${modifier} context "${context}" in pack "${pack}" sets "${name}", which the token set does not have.`);
      blocks.push([`:root[data-${modifier}="${context}"] {`, ...[...tokens].map(([name, token]) => `  ${property(name)}: ${cssValue(token, name)};`), "}"].join("\n"));
    }
  }
  return "/* Generated by node interfaces/tools/tokens.mjs --write. Edit tokens/ instead. */\n" + blocks.join("\n\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const packs = listPacks();
  const declarations = styleFiles(root).flatMap(file =>
    declaredColorPairs(readFileSync(join(root, file), "utf8")).map(pair => ({ ...pair, file })));
  for (const pack of packs) {
    const applicable = declarations.filter(({ file }) => !file.startsWith("interfaces/") || file.startsWith(`interfaces/${pack}/`));
    const output = new URL(`../${pack}/tokens.css`, import.meta.url);
    const light = readTokens("light", {}, pack);
    const dark = readTokens("dark", {}, pack);
    const css = stylesheet(light, dark, pack);
    if (process.argv.includes("--write")) writeFileSync(output, css);
    if (!existsSync(output) || readFileSync(output, "utf8").replaceAll("\r\n", "\n") !== css) {
      throw new Error(`The interface tokens for pack "${pack}" are out of date. Run node interfaces/tools/tokens.mjs --write.`);
    }
    const palettes = [undefined, ...paletteContexts(pack).map((entry) => entry.context)];
    for (const palette of palettes) {
      const contexts = palette ? { palette } : {};
      for (const theme of ["light", "dark"]) {
        const tokens = readTokens(theme, contexts, pack);
        const label = palette ? `${pack}/${palette}/${theme}` : `${pack}/${theme}`;
        for (const problem of declaredContrastProblems(applicable, tokens, theme)) {
          console.error(`${label}: ${problem}`);
          process.exitCode = 1;
        }
        for (const { foreground, background, ratio } of lowContrast(tokens)) {
          console.error(`${label}: ${foreground} on ${background} is ${ratio.toFixed(2)}:1, expected at least 4.5:1.`);
          process.exitCode = 1;
        }
      }
    }
    const skinFiles = globSync(`interfaces/${pack}/skin/*.css`, { cwd: root }).sort();
    for (const file of [...skinFiles, ...sharedMigrated]) {
      const problems = styleProblems(readFileSync(join(root, file), "utf8"), light);
      if (!problems.length) continue;
      console.error(`${file} (pack ${pack}):\n  ${problems.join("\n  ")}`);
      process.exitCode = 1;
    }
    // Each pack names the contexts its token set has (U2); they are the resolver's.
    const { tokens } = await import(new URL(`../${pack}/tokens.ts`, import.meta.url).href);
    if (JSON.stringify(tokens.contexts) !== JSON.stringify(tokenContexts(pack))) {
      console.error(`interfaces/${pack}/tokens.ts lists the token contexts ${JSON.stringify(tokens.contexts)}; the token set has ${JSON.stringify(tokenContexts(pack))}.`);
      process.exitCode = 1;
    }
  }
  for (const problem of retiredStyleProblems(root)) {
    console.error(problem);
    process.exitCode = 1;
  }
  if (!process.exitCode) console.log(`Design tokens: ${pairs.length} semantic pairs and ${declarations.length} CSS color pairs checked across ${packs.length} pack(s) (${packs.join(", ")}).`);
}
