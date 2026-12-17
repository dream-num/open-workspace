import { useMemo, useSyncExternalStore } from "react";
import { useAppearance } from "./interface.ts";

/*
 * An organization's brand on the page (U4; docs/design/interface.md, section 8). A page wears one interface pack and,
 * over it, at most one brand: the pack's tokens are custom properties on the root element, and the brand's values are
 * written over them while the page runs, so a brand needs no build and no pack is loaded for it.
 *
 * The frame knows no module, so it does not know where a brand is kept: an app says it has the organization's brand
 * (`AppManifest.brand`), and the frame asks it once who is signed in is known, and again when one of the events it
 * names arrives. What comes back is small and already worked out: the ramp of the color, and the names of the shape
 * and the font, which the pack's own contexts turn into values (`data-shape`, `data-font`; interfaces/tools).
 * The last brand read is kept in the browser and applied before the server answers, so a page does not show the
 * pack's color first and the company's a moment later.
 */

export interface BrandLink { label: string; href: string }
/** A brand as an app hands it to the frame. Every part is optional: what is missing stays the pack's. */
export interface Brand {
  productName?: string | null;
  /** Defaults for every location. Keep the overrides separate so they can be removed independently. */
  sharedLogo?: { url: string } | null;
  sharedLogoDark?: { url: string } | null;
  favicon?: { url: string } | null;
  signInLogo?: { url: string } | null;
  signInLogoDark?: { url: string } | null;
  logoDark?: { url: string } | null;
  markDark?: { url: string } | null;
  /** The organization's name, beside its logo and in place of it where there is none. */
  name?: string | null;
  /** Images on the page's own origin. The logo is drawn in every header; the mark where the logo does not fit. */
  logo?: { url: string } | null;
  mark?: { url: string } | null;
  /** The primary ramp, by step (50 to 900), each as #rrggbb, in place of the pack's. */
  ramp?: Record<string, string> | null;
  /** The pack's contexts in effect. `default`, or nothing, is the pack's own. */
  font?: string | null;
  shape?: string | null;
  /** The workspace acoustic sound pack (`crystal`, `marimba`, or `rhodes`). */
  sound?: string | null;
  /** Links the organization adds to the apps launcher. */
  navigation?: BrandLink[] | null;
}
/** Where the frame reads the organization's brand from: an app's manifest names one. */
export interface BrandSource {
  /** Loads what it needs itself; nothing when the organization has no brand. A failure leaves the page as it is. */
  read(): Promise<Brand | undefined>;
  /** Only the product name and images explicitly published for signed-out visitors. */
  signIn?(): Promise<Brand | undefined>;
  /** The types of live event after which the brand is read again. */
  events?: string[];
}

/** Said on `window` after the root element's tokens changed, for what read them once: the fonts, an editor's theme. */
export const TOKENS_CHANGED = "ow-tokens";

const COLOR = /^#[0-9a-f]{6}$/i;
const CONTEXT = /^[a-z][a-z0-9-]{0,31}$/;
const STEP = /^\d{1,4}$/;
const context = (value: string | null | undefined) => value && value !== "default" && CONTEXT.test(value) ? value : undefined;

/** An address the page may draw or follow: on its own origin for a picture, a page of the workspace or https for a link. */
function ownAddress(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const address = new URL(url, window.location.origin);
    return address.origin === window.location.origin && !address.pathname.startsWith("//") ? address.pathname + address.search : undefined;
  } catch {
    return undefined;
  }
}
function picture(image: { url: string } | null | undefined) {
  const url = ownAddress(image?.url);
  return url ? { url } : null;
}
const followable = (href: string) => href.startsWith("#/") || /^https:\/\//i.test(href);

/**
 * What a brand writes on the root element: the custom properties of its ramp, and the attributes that name the pack's
 * contexts. Only what has the form of a color or of a context's name is written, whatever the source said.
 */
export function brandTokens(brand: Brand | undefined): { properties: Record<string, string>; attributes: { brandColor?: string; shape?: string; font?: string } } {
  const steps = Object.entries(brand?.ramp ?? {}).filter(([step, color]) => STEP.test(step) && typeof color === "string" && COLOR.test(color));
  const shape = context(brand?.shape);
  const font = context(brand?.font);
  return {
    properties: Object.fromEntries(steps.map(([step, color]) => [`--ow-palette-primary-${step}`, color.toLowerCase()])),
    attributes: { ...(steps.length ? { brandColor: "" } : {}), ...(shape ? { shape } : {}), ...(font ? { font } : {}) },
  };
}

let current: Brand | undefined;
let written: string[] = [];
const listeners = new Set<() => void>();

/** Writes a brand over the pack's tokens, or takes the last one off, and tells who draws its name, marks and links. */
export function applyBrand(brand: Brand | undefined) {
  current = brand && {
    ...brand,
    sharedLogo: picture(brand.sharedLogo), sharedLogoDark: picture(brand.sharedLogoDark),
    logo: picture(brand.logo), logoDark: picture(brand.logoDark),
    mark: picture(brand.mark), markDark: picture(brand.markDark),
    signInLogo: picture(brand.signInLogo), signInLogoDark: picture(brand.signInLogoDark),
    favicon: picture(brand.favicon),
    navigation: (brand.navigation ?? []).filter((link) => link && typeof link.label === "string" && typeof link.href === "string" && followable(link.href)),
  };
  const root = document.documentElement;
  const { properties, attributes } = brandTokens(brand);
  for (const name of written) if (!(name in properties)) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(properties)) root.style.setProperty(name, value);
  written = Object.keys(properties);
  for (const name of ["brandColor", "shape", "font"] as const) {
    const value = attributes[name];
    if (value === undefined) delete root.dataset[name]; else root.dataset[name] = value;
  }
  const soundPack = brand?.sound && CONTEXT.test(brand.sound) ? brand.sound : undefined;
  if (soundPack === undefined) delete root.dataset.sound; else root.dataset.sound = soundPack;
  window.dispatchEvent(new Event(TOKENS_CHANGED));
  listeners.forEach((listener) => listener());
}

/** Resolve at display time so replacing a shared image never rewrites a location's settings. */
export function brandForTheme(brand: Brand, theme: "light" | "dark"): Brand {
  const dark = theme === "dark";
  const shared = dark ? brand.sharedLogoDark ?? brand.sharedLogo : brand.sharedLogo ?? brand.sharedLogoDark;
  // A location with only a regular override keeps that image in both themes.
  const image = (regular: Brand["logo"], variant: Brand["logo"]) => (dark ? variant : undefined) ?? regular ?? shared;
  return {
    ...brand,
    logo: image(brand.logo, brand.logoDark),
    mark: image(brand.mark, brand.markDark),
    signInLogo: image(brand.signInLogo, brand.signInLogoDark),
    favicon: brand.favicon ?? shared,
  };
}

/** The brand in effect, for the parts of the page that draw its name, its marks and its links. */
export function useBrand(): Brand | undefined {
  const { resolvedTheme } = useAppearance();
  const brand = useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => current, () => undefined);
  return useMemo(() => brand && brandForTheme(brand, resolvedTheme), [brand, resolvedTheme]);
}

const KEPT = "ow-brand";
function kept(scope: string): Brand | undefined {
  try {
    const stored = JSON.parse(window.localStorage.getItem(KEPT) ?? "null") as { scope?: string; brand?: Brand } | null;
    return stored?.scope === scope ? stored.brand : undefined;
  } catch {
    return undefined;
  }
}
function keep(scope: string, brand: Brand | undefined) {
  try {
    if (brand) window.localStorage.setItem(KEPT, JSON.stringify({ scope, brand }));
    else window.localStorage.removeItem(KEPT);
  } catch { /* a browser that keeps nothing reads the brand each time */ }
}

/**
 * Wears the brand of the organization `scope` names (account.ts, `sessionScope`): the one kept from the last visit at
 * once, then what `source` reads. Answers how to read it again, as after an event, and how to stop.
 */
export function followBrand(scope: string, source: BrandSource): { reload(): void; stop(): void } {
  let live = true;
  let asked = 0;
  const before = kept(scope);
  if (before) applyBrand(before);
  const reload = () => {
    const turn = ++asked;
    void source.read().then((brand) => {
      // An answer that arrives after a later one, or after the organization changed, is not worn.
      if (!live || turn !== asked) return;
      keep(scope, brand);
      applyBrand(brand);
    }, () => { /* the page keeps what it wears */ });
  };
  reload();
  return { reload, stop() { live = false; applyBrand(undefined); } };
}
