type Ramps = { primary: Record<number, string>; gray: Record<number, string> };

/** Editors and the render page read the installed interface's colors through the same CSS properties. */
export function themeFromTokens<T extends Ramps>(fallback: T, root = document.documentElement): T {
  const css = getComputedStyle(root);
  const ramp = (name: string, defaults: Record<number, string>) => Object.fromEntries(
    Object.entries(defaults).map(([shade, value]) => [shade, css.getPropertyValue(`--ow-palette-${name}-${shade}`).trim() || value]),
  );
  return { ...fallback, primary: ramp("primary", fallback.primary), gray: ramp("neutral", fallback.gray) };
}
