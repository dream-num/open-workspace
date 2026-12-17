import type { ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ServerConfigDefinition } from "./values.ts";

/*
 * An organization's brand as configuration (U4; EXT-02, EXT-10; docs/design/interface.md, section 8): its name, its
 * marks, one color, a font, the shape of corners and the links it adds to the workspace's navigation. Each is an
 * ordinary setting, resolved from the deployment to the organization, changed with the version it was read at, with
 * its history. Nothing here is a store of its own.
 *
 * A brand is written over whatever interface pack the page wears, so what it may hold is decided here, once, and
 * every pack is checked against it (scripts/tokens.test.mjs):
 * - The color becomes the primary ramp of the pack's palette. The company's own color is step 600, kept exactly; the
 *   other nine steps are worked out from it, each at a fixed relative luminance, so a pair of steps a pack writes text
 *   with has the same contrast whatever the color is.
 * - Step 600 is the one step whose luminance is the company's. A pack may write text in it on step 100 or on anything
 *   lighter, and white on it. A color that cannot carry that (WCAG 2.2, 1.4.3: 4.5 to 1) is refused when it is saved,
 *   with the ratio measured and the nearest shade of it that can.
 * - A font and a shape are chosen among contexts every pack brings for them, never given as free values.
 * - A mark is a reference to an image the workspace keeps itself (modules/admin/server/brand.ts), never an address.
 */

export const BRAND_STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900] as const;
export type BrandStep = (typeof BRAND_STEPS)[number];
/** The primary ramp a brand's color gives, each step as #rrggbb. */
export type BrandRamp = Record<BrandStep, string>;

/** The step that is the company's own color. */
export const BRAND_OWN_STEP: BrandStep = 600;
/** The contrast text needs against what it stands on (WCAG 2.2, success criterion 1.4.3, level AA). */
export const TEXT_CONTRAST = 4.5;

/**
 * The relative luminance of each step and its share of the color's chroma. They are those of the default pack's own
 * ramp, so that its color, #0b57d0, gives its ramp back, and any other color a ramp of the same weights.
 */
const TONES: Record<BrandStep, { luminance: number; chroma: number }> = {
  50: { luminance: 0.8663, chroma: 0.104 }, 100: { luminance: 0.7588, chroma: 0.199 }, 200: { luminance: 0.5607, chroma: 0.4 },
  300: { luminance: 0.4057, chroma: 0.614 }, 400: { luminance: 0.2446, chroma: 0.904 }, 500: { luminance: 0.1831, chroma: 0.977 },
  600: { luminance: 0.1144, chroma: 1 }, 700: { luminance: 0.0649, chroma: 0.816 }, 800: { luminance: 0.0314, chroma: 0.607 },
  900: { luminance: 0.0144, chroma: 0.435 },
};

type Triple = [number, number, number];
const HEX = /^#[0-9a-f]{6}$/;
const linear = (channel: number) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
const encoded = (channel: number) => channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
const channels = (color: string) => [1, 3, 5].map((at) => linear(parseInt(color.slice(at, at + 2), 16) / 255)) as Triple;
const hex = (light: Triple) => `#${light.map((channel) => Math.round(Math.min(1, Math.max(0, encoded(channel))) * 255).toString(16).padStart(2, "0")).join("")}`;
const luminanceOf = ([red, green, blue]: Triple) => 0.2126 * red + 0.7152 * green + 0.0722 * blue;

// Oklab (Björn Ottosson, 2020), in which a color keeps its hue while it is made lighter or darker.
function toLab([red, green, blue]: Triple): Triple {
  const long = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const medium = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const short = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  return [0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short, 1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short,
    0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short];
}
function fromLab(lightness: number, a: number, b: number): Triple {
  const long = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short, -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short];
}
const displayable = (light: Triple) => light.every((channel) => channel >= -1e-4 && channel <= 1 + 1e-4);

/** The color's hue at a relative luminance, with `share` of its chroma or as much of that as a screen can show. */
function shade(color: string, luminance: number, share: number): string {
  const [, a, b] = toLab(channels(color));
  const chroma = Math.hypot(a, b) * share;
  const hue = Math.atan2(b, a);
  const at = (lightness: number): Triple => {
    const made = (amount: number) => fromLab(lightness, amount * Math.cos(hue), amount * Math.sin(hue));
    let most = chroma;
    if (!displayable(made(most))) {
      let least = 0;
      for (let step = 0; step < 24; step++) {
        const middle = (least + most) / 2;
        if (displayable(made(middle))) least = middle; else most = middle;
      }
      most = least;
    }
    return made(most).map((channel) => Math.min(1, Math.max(0, channel))) as Triple;
  };
  let darker = 0;
  let lighter = 1;
  for (let step = 0; step < 30; step++) {
    const middle = (darker + lighter) / 2;
    if (luminanceOf(at(middle)) < luminance) darker = middle; else lighter = middle;
  }
  return hex(at((darker + lighter) / 2));
}

/** The relative luminance of #rrggbb, 0 to 1, as WCAG 2.2 defines it for sRGB. */
export const luminance = (color: string) => luminanceOf(channels(color));

/** The contrast of two colors, 1 to 21 (WCAG 2.2). It is the formula the packs' own check uses (interfaces/tools/tokens.mjs). */
export function contrast(one: string, other: string): number {
  const [light, dark] = [luminance(one), luminance(other)].sort((left, right) => right - left);
  return (light + 0.05) / (dark + 0.05);
}

/** A color as the settings keep it: #rrggbb in lower case. Anything else is refused. */
export function brandHex(value: unknown): string {
  const color = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!HEX.test(color)) throw new WorkspaceError("invalid_input", "A brand color is written as #rrggbb, such as #0b57d0.");
  return color;
}

/** The primary ramp a color gives: the color itself at step 600, and its hue at the luminance of every other step. */
export function brandRamp(color: string): BrandRamp {
  const own = brandHex(color);
  return Object.fromEntries(BRAND_STEPS.map((step) => [step, step === BRAND_OWN_STEP ? own : shade(own, TONES[step].luminance, TONES[step].chroma)])) as BrandRamp;
}

/** What is measured of a color before it becomes a brand's. */
export interface BrandColorCheck {
  color: string;
  ramp: BrandRamp;
  /** The contrast of the color as text on step 100 of its ramp, the darkest ground a pack may put it on. */
  onTint: number;
  /** The contrast of white text on the color. */
  underWhite: number;
  /** Whether both reach 4.5 to 1. */
  readable: boolean;
  /** The nearest shade of the color that does, when it does not itself. */
  nearest?: string;
}

const measured = (color: string) => {
  const ramp = brandRamp(color);
  const onTint = contrast(color, ramp[100]);
  const underWhite = contrast("#ffffff", color);
  return { color, ramp, onTint, underWhite, readable: onTint >= TEXT_CONTRAST && underWhite >= TEXT_CONTRAST };
};

/** Measures a color as a brand's primary would be measured, and names the nearest readable shade of one that fails. */
export function checkBrandColor(value: unknown): BrandColorCheck {
  const found = measured(brandHex(value));
  if (found.readable) return found;
  // The same hue, darker, from the luminance the rule allows downwards, until the rounded color passes.
  let target = (TONES[100].luminance + 0.05) / TEXT_CONTRAST - 0.05;
  let nearest = "#000000";
  for (; target > 0; target -= 0.002) {
    const candidate = shade(found.color, target, 1);
    if (measured(candidate).readable) { nearest = candidate; break; }
  }
  return { ...found, nearest };
}

/** A ratio as people read it: 4.48, never rounded up to a pass. */
export const ratioText = (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(2);

/** The color, or the refusal that says what was measured. */
function readableColor(value: ConfigValue): string {
  const found = checkBrandColor(value);
  if (found.readable) return found.color;
  const [what, ratio] = found.onTint < TEXT_CONTRAST ? [`as text on its own light tint ${found.ramp[100]}`, found.onTint] : ["under white text", found.underWhite];
  throw new WorkspaceError("invalid_input", `The brand color ${found.color} cannot be read ${what}: it measures ${ratioText(ratio)} to 1, and text needs ${TEXT_CONTRAST} to 1 (WCAG 2.2, 1.4.3). The nearest shade of it that can be read is ${found.nearest}.`);
}

/** A link an organization adds to the workspace's navigation. */
export interface BrandLink { label: string; href: string }

/** The most links a brand adds, and the longest label: the launcher shows them all, three to a row. */
export const BRAND_LINKS = 12;
export const BRAND_LINK_LABEL = 40;
/** The longest name: what the workspace holds every name to. */
export const BRAND_NAME = 200;

const SEPARATOR = "|";
/** A link as the setting keeps it, one text per link: the label, a bar, the address. */
/** An address never holds the bar itself, so the last bar of a link's text is the one before its address. */
const barless = (href: string) => href.replaceAll(SEPARATOR, "%7C");
export const brandLinkText = (link: BrandLink) => `${link.label}${SEPARATOR}${barless(link.href)}`;

function brandLink(entry: string): BrandLink {
  const at = entry.lastIndexOf(SEPARATOR);
  const label = at < 0 ? "" : entry.slice(0, at).trim();
  const href = at < 0 ? "" : entry.slice(at + 1).trim();
  if (!label || !href) throw new WorkspaceError("invalid_input", `A navigation link is written as its label, a bar and its address, such as Intranet|https://intranet.example. "${entry}" is not.`);
  if ([...label].length > BRAND_LINK_LABEL) throw new WorkspaceError("invalid_input", `A navigation link's label has at most ${BRAND_LINK_LABEL} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(label)) throw new WorkspaceError("invalid_input", "A navigation link's label is one line of text.");
  if (href.startsWith("#/")) {
    if (/\s/.test(href)) throw new WorkspaceError("invalid_input", "A page of the workspace is named by its address after #, without spaces.");
    return { label, href: barless(href) };
  }
  let address: URL | undefined;
  try { address = new URL(href); } catch { /* refused below */ }
  // A link opens a page: an address that runs a script, or carries a password, is not one.
  if (!address || address.protocol !== "https:" || address.username || address.password) {
    throw new WorkspaceError("invalid_input", `A navigation link leads to a page of the workspace (#/…) or to an https address without credentials. "${href}" does neither.`);
  }
  return { label, href: barless(address.href) };
}

/** The links a brand's navigation setting holds, in its order. */
export function brandLinks(value: ConfigValue | undefined): BrandLink[] {
  return Array.isArray(value) ? value.map(brandLink) : [];
}

/** The kinds of image a mark may be, by the extension its reference ends in. SVG is not one: it can carry scripts. */
export const BRAND_IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as const;
export type BrandImageExtension = keyof typeof BRAND_IMAGE_TYPES;
/** A mark as its setting refers to it: the SHA-256 of its bytes and the kind of image they are. */
export const BRAND_IMAGE = /^([0-9a-f]{64})\.(png|jpg|gif|webp)$/;

export const brandKeys = {
  name: "workspace.brand.name", logo: "workspace.brand.logo", mark: "workspace.brand.mark", color: "workspace.brand.color",
  font: "workspace.brand.font", shape: "workspace.brand.shape", sound: "workspace.brand.sound", navigation: "workspace.brand.navigation",
  productName: "workspace.brand.productName", favicon: "workspace.brand.favicon", logoDark: "workspace.brand.logoDark", markDark: "workspace.brand.markDark",
  sharedLogo: "workspace.brand.sharedLogo", sharedLogoDark: "workspace.brand.sharedLogoDark",
  signInLogo: "workspace.brand.signInLogo", signInLogoDark: "workspace.brand.signInLogoDark",
  imageKilobytes: "workspace.brand.imageKilobytes", imageWidth: "workspace.brand.imageWidth", imageHeight: "workspace.brand.imageHeight",
} as const;
export const signInImages = ["sharedLogo", "sharedLogoDark", "favicon", "signInLogo", "signInLogoDark"] as const;
export const brandImages = ["logo", "mark", "logoDark", "markDark", ...signInImages] as const;
export const brandFields = ["name", ...brandImages, "color", "font", "shape", "sound", "navigation", "productName"] as const;
export type BrandField = (typeof brandFields)[number];
/** Whether a setting is part of the brand. */
export const isBrandKey = (key: string) => key.startsWith("workspace.brand.");

export const brandFonts = ["default", "system", "serif"] as const;
export const brandShapes = ["default", "soft", "square"] as const;
export const brandSounds = ["crystal", "marimba", "rhodes"] as const;

const image = (value: ConfigValue) => {
  if (typeof value !== "string" || !BRAND_IMAGE.test(value)) {
    throw new WorkspaceError("invalid_input", "A brand's mark is set by sending the image (admin.brand.image.set), which keeps it and writes its reference here. An address or a file name is not one.");
  }
  return value;
};
const brand = (name: keyof typeof brandKeys, variable: string, more: Omit<ServerConfigDefinition, "key" | "version" | "env" | "scopes" | "effect">): ServerConfigDefinition =>
  ({ key: brandKeys[name], version: 1, env: `WORKSPACE_BRAND_${variable}`, scopes: ["organization"], effect: "live", ...more });

function normalizeName(value: ConfigValue) {
  const name = String(value).trim().replace(/\s+/g, " ");
  if (!name || [...name].length > BRAND_NAME) throw new WorkspaceError("invalid_input", `A brand name has 1 to ${BRAND_NAME} characters.`);
  return name;
}

/** The brand's settings: what an organization's administrators set in Admin › Account › Brand, and a deployment for all of its organizations. */
export const brandSettings: ServerConfigDefinition[] = [
  brand("name", "NAME", {
    type: "string", label: "Brand name",
    description: `The name the workspace shows for the organization, beside its logo and in place of it where there is none. At most ${BRAND_NAME} characters. Not set, the workspace shows its own names only.`,
    normalize: normalizeName,
  }),
  brand("productName", "PRODUCT_NAME", {
    type: "string", label: "Product name", normalize: normalizeName,
    description: "The product name in page titles and entry pages. The default organization also sets the public sign-in name.",
  }),
  brand("sharedLogo", "SHARED_LOGO", {
    type: "string", label: "Shared light theme logo", normalize: image,
    description: "Default for the browser tab, sign-in pages, headers and compact marks. The default organization's shared logos are public.",
  }),
  brand("sharedLogoDark", "SHARED_LOGO_DARK", {
    type: "string", label: "Shared dark theme logo", normalize: image,
    description: "Shared logo for dark mode. A single shared logo covers both themes. The default organization's shared logos are public.",
  }),
  brand("logo", "LOGO", {
    type: "string", label: "Logo",
    description: "The organization's logo, shown in every header beside the account. It is a reference to an image the workspace keeps, written by admin.brand.image.set: a raster image (static SVG uploads are converted to PNG), within the limits below. A deployment cannot set it from its environment.",
    normalize: image,
  }),
  brand("mark", "MARK", {
    type: "string", label: "Mark",
    description: "The organization's small mark, about as wide as it is high, shown where the logo does not fit, as in a header on a phone. Kept and limited as the logo is.",
    normalize: image,
  }),
  brand("logoDark", "LOGO_DARK", {
    type: "string", label: "Dark theme logo", normalize: image,
    description: "Header logo for dark themes. Defaults to the regular logo.",
  }),
  brand("markDark", "MARK_DARK", {
    type: "string", label: "Dark theme mark", normalize: image,
    description: "Compact mark for dark themes. Defaults to the regular mark.",
  }),
  brand("favicon", "FAVICON", {
    type: "string", label: "Browser tab icon", normalize: image,
    description: "Icon for browser tabs. The default organization also sets the public sign-in icon.",
  }),
  brand("signInLogo", "SIGN_IN_LOGO", {
    type: "string", label: "Sign-in logo", normalize: image,
    description: "Entry page logo. The default organization also sets the public sign-in logo.",
  }),
  brand("signInLogoDark", "SIGN_IN_LOGO_DARK", {
    type: "string", label: "Dark theme sign-in logo", normalize: image,
    description: "Entry page logo for dark themes. The default organization also sets the public dark sign-in logo.",
  }),
  brand("color", "COLOR", {
    type: "string", label: "Brand color",
    description: "The organization's color as #rrggbb. It becomes the primary color of the interface, and the lighter and darker steps beside it are worked out from it. A color that text cannot be read in, or on, is refused with the contrast measured (4.5 to 1, WCAG 2.2). Not set, the interface keeps its own.",
    normalize: readableColor,
  }),
  brand("font", "FONT", {
    type: "enum", options: [...brandFonts], default: "default", label: "Font",
    description: "The typeface of the interface: default keeps the interface's own, system uses the one of the person's device, serif a serif one of the device. Fonts are never fetched from another site.",
  }),
  brand("shape", "SHAPE", {
    type: "enum", options: [...brandShapes], default: "default", label: "Corner shape",
    description: "How corners are drawn: default keeps the interface's own, soft rounds every corner a little and none fully, square rounds none. Pictures of people stay round.",
  }),
  brand("sound", "SOUND", {
    type: "enum", options: [...brandSounds], default: "crystal", label: "Sound pack",
    description: "The synthesized acoustic theme used for voice summon, calls and meeting chimes: crystal (default airy C-major chimes), marimba (warm F-major wooden percussion), or rhodes (smooth D-major electric piano chords). Synthesized locally in the browser with no external audio files.",
  }),
  brand("navigation", "NAVIGATION", {
    type: "list", default: [], label: "Navigation links",
    description: `The links the organization adds to the apps launcher, in order, each written as its label, a bar and its address: Intranet|https://intranet.example. An address is a page of the workspace (#/…) or an https address. At most ${BRAND_LINKS}, the workspace's own number.`,
    normalize(value) {
      const links = brandLinks(value);
      if (links.length > BRAND_LINKS) throw new WorkspaceError("invalid_input", `A brand adds at most ${BRAND_LINKS} navigation links, and this has ${links.length}.`);
      return links.map(brandLinkText);
    },
  }),
  brand("imageKilobytes", "IMAGE_KILOBYTES", {
    type: "integer", default: 10, minimum: 1, maximum: 2048, narrows: true, label: "Largest brand image",
    description: "The largest logo or mark the organization takes, in kilobytes. 10 by default, the size Microsoft 365 takes for an organization's logo; Google Workspace publishes none.",
  }),
  brand("imageWidth", "IMAGE_WIDTH", {
    type: "integer", default: 320, minimum: 16, maximum: 4096, narrows: true, label: "Widest brand image",
    description: "The widest logo or mark the organization takes, in pixels. 320 by default, the width Google Workspace shows a custom logo at.",
  }),
  brand("imageHeight", "IMAGE_HEIGHT", {
    type: "integer", default: 132, minimum: 16, maximum: 4096, narrows: true, label: "Highest brand image",
    description: "The highest logo or mark the organization takes, in pixels. 132 by default, the height Google Workspace shows a custom logo at.",
  }),
];
