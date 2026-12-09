/**
 * Optical-size SVG paths for one Material Symbol (weight 400, viewBox `0 -960 960 960`).
 * - `d20`: opsz=20, used for rendered sizes <= 20px (sidebars, menus, dense controls, list rows)
 * - `d24`: opsz=24, used for rendered sizes 21..39px (top bars, primary buttons, 24-32px marks)
 * - `d48`: opsz=48 (optional), used for large empty states >= 40px; falls back to `d24`
 * - `f20` / `f24`: optional FILL=1 solid paths at opsz=20 and opsz=24
 */
export interface SymbolPaths {
  name: string;
  d20: string;
  d24: string;
  d48?: string;
  f20?: string;
  f24?: string;
}

/** Selects the optimal SVG path for the requested rendered pixel size and fill state. */
export function resolveSymbolPath(paths: SymbolPaths, size: number | string, filled: boolean): string {
  const px = typeof size === "number" ? size : Number.parseFloat(size) || 24;
  if (px <= 20) return (filled && paths.f20) || paths.d20;
  if (px >= 40 && !filled && paths.d48) return paths.d48;
  return (filled && (paths.f24 ?? paths.f20)) || paths.d24;
}
