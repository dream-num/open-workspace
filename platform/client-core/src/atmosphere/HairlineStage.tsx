import { useCallback, useEffect, useRef, type PointerEvent, type ReactNode } from "react";
import "./atmosphere.css";

export type HairlineVariant =
  | "portal"
  | "models"
  | "speech"
  | "features"
  | "starter"
  | "profile"
  | "agent"
  | "skills"
  | "meet-empty"
  | "calls-empty";

export type HairlineTone =
  | "neutral"
  | "primary"
  | "secondary"
  | "success"
  | "warning"
  | "tertiary"
  | "error";

export interface HairlineStageProps {
  variant: HairlineVariant;
  /** Activates subtle focal hairline luminance when an AI model answers or in live empty states. */
  alive?: boolean;
  /** Tighter framing for sidebar rails. */
  compact?: boolean;
  /** Borderless floating stage for empty-state illustrations inside apps. */
  frameless?: boolean;
  /** Enables damped pointer parallax on fine-pointer devices. */
  interactive?: boolean;
  className?: string;
}

const COS30 = 0.8660254;
const SIN30 = 0.5;
const CX = 210;
const CY = 152;

type Pt = readonly [number, number];

/** Projects 3D isometric space (x: right-down, y: left-down, z: up) to 2D SVG coordinates. */
export function isoPoint(x: number, y: number, z = 0, cx = CX, cy = CY): Pt {
  return [
    +(cx + (x - y) * COS30).toFixed(2),
    +(cy + (x + y) * SIN30 - z).toFixed(2),
  ];
}

function closedPath(points: readonly Pt[]): string {
  if (!points.length) return "";
  return `M ${points[0][0]} ${points[0][1]} ` + points.slice(1).map(([x, y]) => `L ${x} ${y}`).join(" ") + " Z";
}

function openPath(points: readonly Pt[]): string {
  if (!points.length) return "";
  return `M ${points[0][0]} ${points[0][1]} ` + points.slice(1).map(([x, y]) => `L ${x} ${y}`).join(" ");
}

/** 2D convex hull (Andrew's monotone chain) for clean rounded-solid outer silhouettes with zero vertical corner edges. */
function convexHull(points: readonly Pt[]): Pt[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length <= 2) return sorted;
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Pt[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

/** Smooth rounded rectangle ring in 3D isometric space (every corner rounded before hull extraction). */
function roundedRectRing(x: number, y: number, z: number, rx: number, ry: number, radius: number, segments = 6): Pt[] {
  const r = Math.max(0.5, Math.min(radius, rx * 0.92, ry * 0.92));
  const corners: readonly [number, number, number, number][] = [
    [x + rx - r, y - ry + r, -Math.PI / 2, 0],
    [x + rx - r, y + ry - r, 0, Math.PI / 2],
    [x - rx + r, y + ry - r, Math.PI / 2, Math.PI],
    [x - rx + r, y - ry + r, Math.PI, Math.PI * 1.5],
  ];
  const out: Pt[] = [];
  for (const [cx, cy, start, end] of corners) {
    for (let i = 0; i <= segments; i++) {
      const a = start + ((end - start) * i) / segments;
      out.push(isoPoint(cx + Math.cos(a) * r, cy + Math.sin(a) * r, z));
    }
  }
  return out;
}

/** Smooth isometric circle ring on horizontal plane z. */
function circleRing(x: number, y: number, z: number, radius: number, segments = 36): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    out.push(isoPoint(x + Math.cos(a) * radius, y + Math.sin(a) * radius, z));
  }
  return out;
}

/** Tilted 3D elliptical ring for orbital/gimbal hairlines. */
function tiltedRing(x: number, y: number, z: number, radius: number, tiltX: number, tiltY = 0, segments = 40): Pt[] {
  const out: Pt[] = [];
  const cx = Math.cos(tiltX), sx = Math.sin(tiltX);
  const cy = Math.cos(tiltY), sy = Math.sin(tiltY);
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const lx = Math.cos(a) * radius;
    const ly = Math.sin(a) * radius;
    const y1 = ly * cx;
    const z1 = ly * sx;
    const x2 = lx * cy + z1 * sy;
    const z2 = -lx * sy + z1 * cy;
    out.push(isoPoint(x + x2, y + y1, z + z2));
  }
  return out;
}

/**
 * Monochrome architectural stroke hierarchy backed 100% by --ow-* semantic tokens.
 * Following Hairline's core restraint: two crisp stroke weights (hi / lo), hidden-line surface occlusion,
 * zero arbitrary color fills, zero drop shadows, zero cartoon neon halos.
 */
const INK = {
  hi: "color-mix(in srgb, var(--ow-color-on-surface) 58%, transparent)",
  lo: "color-mix(in srgb, var(--ow-color-on-surface) 20%, transparent)",
  faint: "color-mix(in srgb, var(--ow-color-on-surface) 11%, transparent)",
  accent: "color-mix(in srgb, var(--ow-color-primary) 74%, transparent)",
  accentLo: "color-mix(in srgb, var(--ow-color-primary) 26%, transparent)",
  occlude: "var(--ow-color-surface)",
} as const;

/**
 * Whisper-clean architectural palette for colorized 3D Hairline figures:
 * 90% neutral monochrome linework + ONE restrained hero accent (~10% translucent tint + crisp hairline edge),
 * matching the refined editorial isometric aesthetic and adapting automatically to light, dark, and brand themes.
 */
const DRAFT = {
  outer: "color-mix(in srgb, var(--ow-color-on-surface) 30%, transparent)",
  inner: "color-mix(in srgb, var(--ow-color-on-surface) 16%, transparent)",
  soft: "color-mix(in srgb, var(--ow-color-on-surface) 10%, transparent)",
  surface: "var(--ow-color-surface)",
} as const;

const TONES: Record<HairlineTone, { fill: string; hi: string; lo: string; dot: string }> = {
  neutral: { fill: DRAFT.surface, hi: DRAFT.outer, lo: DRAFT.inner, dot: INK.accent },
  primary: {
    fill: "color-mix(in srgb, var(--ow-color-primary) 10%, var(--ow-color-surface))",
    hi: "color-mix(in srgb, var(--ow-color-primary) 72%, transparent)",
    lo: "color-mix(in srgb, var(--ow-color-primary) 34%, transparent)",
    dot: "var(--ow-color-primary)",
  },
  secondary: {
    fill: "color-mix(in srgb, var(--ow-color-secondary) 11%, var(--ow-color-surface))",
    hi: "color-mix(in srgb, var(--ow-color-secondary) 72%, transparent)",
    lo: "color-mix(in srgb, var(--ow-color-secondary) 34%, transparent)",
    dot: "var(--ow-color-secondary)",
  },
  success: {
    fill: "color-mix(in srgb, var(--ow-color-success) 11%, var(--ow-color-surface))",
    hi: "color-mix(in srgb, var(--ow-color-success) 74%, transparent)",
    lo: "color-mix(in srgb, var(--ow-color-success) 34%, transparent)",
    dot: "var(--ow-color-success)",
  },
  warning: {
    fill: "color-mix(in srgb, var(--ow-color-warning) 11%, var(--ow-color-surface))",
    hi: "color-mix(in srgb, var(--ow-color-warning) 70%, transparent)",
    lo: "color-mix(in srgb, var(--ow-color-warning) 34%, transparent)",
    dot: "var(--ow-color-warning)",
  },
  tertiary: {
    fill: "color-mix(in srgb, var(--ow-color-tertiary) 11%, var(--ow-color-surface))",
    hi: "color-mix(in srgb, var(--ow-color-tertiary) 72%, transparent)",
    lo: "color-mix(in srgb, var(--ow-color-tertiary) 34%, transparent)",
    dot: "var(--ow-color-tertiary)",
  },
  error: {
    fill: "color-mix(in srgb, var(--ow-color-error) 10%, var(--ow-color-surface))",
    hi: "color-mix(in srgb, var(--ow-color-error) 68%, transparent)",
    lo: "color-mix(in srgb, var(--ow-color-error) 34%, transparent)",
    dot: "var(--ow-color-error)",
  },
};

/**
 * Hairline rounded-solid prism: outer convex hull of top + base rounded rings (no vertical corner lines),
 * opaque hidden-line occlusion fill (neutral or tonal), and subtle indented inward top crease (.lo).
 */
function Solid({ x, y, z, rx, ry, h, r = 8, accent = false, tone, dashed = false }: {
  x: number; y: number; z: number; rx: number; ry: number; h: number; r?: number; accent?: boolean; tone?: HairlineTone; dashed?: boolean;
}) {
  const top = roundedRectRing(x, y, z + h, rx, ry, r);
  const base = roundedRectRing(x, y, z, rx, ry, r);
  const hull = convexHull([...top, ...base]);
  const inset = Math.min(3.5, rx * 0.18, ry * 0.18);
  const crease = rx > inset + 2 && ry > inset + 2
    ? roundedRectRing(x, y, z + h, rx - inset, ry - inset, Math.max(1.5, r - inset * 0.8))
    : undefined;
  const palette = tone ? TONES[tone] : undefined;
  const fill = palette ? palette.fill : INK.occlude;
  const strokeHi = palette ? palette.hi : accent ? INK.accent : INK.hi;
  const strokeLo = palette ? palette.lo : accent ? INK.accentLo : INK.lo;
  const dash = dashed ? "3 3" : undefined;
  return <g>
    <path d={closedPath(hull)} fill={fill} stroke={strokeHi} strokeWidth="1.2" strokeLinejoin="round" strokeLinecap="round" strokeDasharray={dash}/>
    {crease && <path d={closedPath(crease)} fill="none" stroke={strokeLo} strokeWidth="0.85" strokeLinejoin="round" strokeDasharray={dash}/>}
  </g>;
}

/** Hairline rounded disc / cylinder: hull of two horizontal circles (no vertical seams) + inset top ring. */
function Disc({ x, y, z, radius, h, accent = false, tone }: {
  x: number; y: number; z: number; radius: number; h: number; accent?: boolean; tone?: HairlineTone;
}) {
  const top = circleRing(x, y, z + h, radius);
  const base = circleRing(x, y, z, radius);
  const hull = convexHull([...top, ...base]);
  const inner = radius > 6 ? circleRing(x, y, z + h, radius - Math.min(4, radius * 0.22)) : undefined;
  const palette = tone ? TONES[tone] : undefined;
  const fill = palette ? palette.fill : INK.occlude;
  const strokeHi = palette ? palette.hi : accent ? INK.accent : INK.hi;
  const strokeLo = palette ? palette.lo : accent ? INK.accentLo : INK.lo;
  return <g>
    <path d={closedPath(hull)} fill={fill} stroke={strokeHi} strokeWidth="1.2" strokeLinejoin="round"/>
    {inner && <path d={closedPath(inner)} fill="none" stroke={strokeLo} strokeWidth="0.85"/>}
  </g>;
}

/** Projects an arc onto a horizontal isometric plane at z (great for spacious flat-lying tablet/board UI glyphs). */
function planeArc(x: number, y: number, z: number, rx: number, ry: number, start: number, end: number, segments = 18): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = start + ((end - start) * i) / segments;
    out.push(isoPoint(x + Math.cos(a) * rx, y + Math.sin(a) * ry, z));
  }
  return out;
}

/** Projects a clean horizontal hairline line segment between two points on plane z. */
function planeSegment(x1: number, y1: number, x2: number, y2: number, z: number): string {
  const [px1, py1] = isoPoint(x1, y1, z);
  const [px2, py2] = isoPoint(x2, y2, z);
  return `M ${px1} ${py1} L ${px2} ${py2}`;
}

/** Minimalist person avatar (head + shoulder arc) lying flat on an isometric horizontal board at z. */
function PlaneAvatar({ x, y, z, scale = 1, stroke }: { x: number; y: number; z: number; scale?: number; stroke: string }) {
  const head = circleRing(x, y - 5.5 * scale, z, 4.8 * scale, 20);
  const shoulders = planeArc(x, y + 10.5 * scale, z, 11 * scale, 9.5 * scale, Math.PI * 1.15, Math.PI * 1.85, 16);
  return <g>
    <path d={closedPath(head)} fill="none" stroke={stroke} strokeWidth="1.05"/>
    <path d={openPath(shoulders)} fill="none" stroke={stroke} strokeWidth="1.05" strokeLinecap="round"/>
  </g>;
}

/** Crisp video camera outline lying flat on an isometric horizontal plane at z. */
function PlaneCamera({ x, y, z, scale = 1, stroke }: { x: number; y: number; z: number; scale?: number; stroke: string }) {
  const body = roundedRectRing(x - 4 * scale, y, z, 11 * scale, 8 * scale, 2.8 * scale, 4);
  const lens: Pt[] = [
    isoPoint(x + 8 * scale, y - 3 * scale, z),
    isoPoint(x + 16.5 * scale, y - 7 * scale, z),
    isoPoint(x + 16.5 * scale, y + 7 * scale, z),
    isoPoint(x + 8 * scale, y + 3 * scale, z),
  ];
  return <g>
    <path d={closedPath(body)} fill="none" stroke={stroke} strokeWidth="1.15" strokeLinejoin="round"/>
    <path d={closedPath(lens)} fill="none" stroke={stroke} strokeWidth="1.15" strokeLinejoin="round"/>
  </g>;
}

/** Crisp telephone handset silhouette lying flat on an isometric horizontal plane at z. */
function PlaneHandset({ x, y, z, scale = 1, stroke }: { x: number; y: number; z: number; scale?: number; stroke: string }) {
  const pts: readonly [number, number][] = [
    [-14, -4], [-13, -10], [-7, -11], [-4, -6], [-6.5, -3],
    [-2, 2], [3, 6.5], [6, 4], [11, 7], [10, 13],
    [4, 14], [-5, 9], [-10.5, 2.5],
  ];
  const projected = pts.map(([u, v]) => isoPoint(x + u * scale, y + v * scale, z));
  return <path d={closedPath(projected)} fill="none" stroke={stroke} strokeWidth="1.15" strokeLinejoin="round"/>;
}

/** Hairline precision datum ring on the ground plane (replaces cluttered square checkerboards). */
function DatumBase({ radius = 78, z = -44 }: { radius?: number; z?: number }) {
  const outer = circleRing(0, 0, z, radius, 44);
  const inner = circleRing(0, 0, z, radius * 0.56, 36);
  const [x1, y1] = isoPoint(-radius * 1.12, 0, z);
  const [x2, y2] = isoPoint(radius * 1.12, 0, z);
  const [x3, y3] = isoPoint(0, -radius * 1.12, z);
  const [x4, y4] = isoPoint(0, radius * 1.12, z);
  return <g>
    <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={INK.faint} strokeWidth="0.8"/>
    <line x1={x3} y1={y3} x2={x4} y2={y4} stroke={INK.faint} strokeWidth="0.8"/>
    <path d={closedPath(outer)} fill="none" stroke={INK.lo} strokeWidth="0.85" strokeDasharray="2 4"/>
    <path d={closedPath(inner)} fill="none" stroke={INK.faint} strokeWidth="0.8"/>
  </g>;
}

/** Precision focal point marker without cartoon glow blobs. */
function FocalDot({ x, y, z, pulse = false, tone = "primary" }: { x: number; y: number; z: number; pulse?: boolean; tone?: HairlineTone }) {
  const [px, py] = isoPoint(x, y, z);
  const palette = TONES[tone];
  return <g className={pulse ? "atmo-hairline-node atmo-hairline-pulse" : "atmo-hairline-node"}>
    <circle cx={px} cy={py} r="6" fill="none" stroke={palette.lo} strokeWidth="1"/>
    <circle cx={px} cy={py} r="2.4" fill={palette.dot}/>
  </g>;
}

export interface SceneLayers {
  back: ReactNode;
  mid: ReactNode;
  front: ReactNode;
}

/** Builds three clean monochrome Hairline depth strata for each onboarding step variant. */
export function buildScene(variant: HairlineVariant): SceneLayers {
  switch (variant) {
    case "portal": {
      return {
        back: <>
          <DatumBase radius={86} z={-46}/>
          <Solid x={0} y={0} z={-38} rx={62} ry={62} h={10} r={18}/>
        </>,
        mid: <>
          <Solid x={0} y={0} z={-16} rx={48} ry={48} h={12} r={15}/>
          <Solid x={0} y={0} z={8} rx={34} ry={34} h={12} r={12}/>
        </>,
        front: <>
          <Solid x={0} y={0} z={32} rx={20} ry={20} h={14} r={8} accent/>
          <path d={closedPath(tiltedRing(0, 0, 42, 48, 0.32, -0.2))} fill="none" stroke={INK.lo} strokeWidth="0.9" strokeDasharray="3 3"/>
          <FocalDot x={0} y={0} z={46} pulse/>
        </>,
      };
    }

    case "models": {
      // Parabolic gimbal dish inspired by Hairline Dish: stepped pedestal + tilted tracking rings + focal feed.
      return {
        back: <>
          <DatumBase radius={82} z={-46}/>
          <Disc x={0} y={0} z={-42} radius={44} h={8}/>
        </>,
        mid: <>
          <Disc x={0} y={0} z={-30} radius={18} h={24}/>
          <path d={closedPath(tiltedRing(0, 0, 14, 52, 0.42, 0.24))} fill={INK.occlude} stroke={INK.hi} strokeWidth="1.25"/>
          <path d={closedPath(tiltedRing(0, 0, 16, 36, 0.42, 0.24))} fill="none" stroke={INK.lo} strokeWidth="0.9"/>
          <path d={closedPath(tiltedRing(0, 0, 18, 20, 0.42, 0.24))} fill="none" stroke={INK.lo} strokeWidth="0.85"/>
        </>,
        front: <>
          <path d={closedPath(tiltedRing(0, 0, 32, 30, 0.42, 0.24))} fill="none" stroke={INK.accent} strokeWidth="1.15"/>
          <path d={closedPath(tiltedRing(0, 0, 46, 16, 0.42, 0.24))} fill="none" stroke={INK.accentLo} strokeWidth="0.95" strokeDasharray="3 3"/>
          <FocalDot x={-8} y={14} z={44} pulse/>
        </>,
      };
    }

    case "speech": {
      // Sculpted isometric harmonic capsule array (rounded capsules, no boxy edges).
      const bars = [-54, -36, -18, 0, 18, 36, 54];
      const heights = [16, 30, 46, 60, 44, 28, 16];
      const crest = bars.map((bx, i) => isoPoint(bx, 0, -24 + heights[i] + 10));
      return {
        back: <>
          <DatumBase radius={84} z={-42}/>
          <Solid x={0} y={0} z={-38} rx={68} ry={22} h={8} r={14}/>
        </>,
        mid: <>
          {bars.map((bx, i) => (
            <Solid key={bx} x={bx} y={0} z={-26} rx={5.5} ry={11} h={heights[i]} r={5.5} accent={i === 3}/>
          ))}
        </>,
        front: <>
          <path d={openPath(crest)} fill="none" stroke={INK.accent} strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
          <FocalDot x={0} y={0} z={46} pulse/>
        </>,
      };
    }

    case "features": {
      // 3x3 tactile Hairline Terrain / Riffle field of rounded architectural tiles.
      const coords = [-34, 0, 34];
      const heights: Record<string, number> = {
        "-34,-34": 10, "0,-34": 18, "34,-34": 12,
        "-34,0": 20, "0,0": 32, "34,0": 18,
        "-34,34": 12, "0,34": 16, "34,34": 10,
      };
      return {
        back: <>
          <DatumBase radius={88} z={-46}/>
          <Solid x={0} y={0} z={-40} rx={58} ry={58} h={8} r={16}/>
        </>,
        mid: <>
          {coords.flatMap((x) => coords.map((y) => {
            const key = `${x},${y}`;
            const isCenter = x === 0 && y === 0;
            return <Solid key={key} x={x} y={y} z={-28} rx={12.5} ry={12.5} h={heights[key]} r={5} accent={isCenter}/>;
          }))}
        </>,
        front: <>
          <path d={closedPath(roundedRectRing(0, 0, 14, 48, 48, 12))} fill="none" stroke={INK.lo} strokeWidth="0.9" strokeDasharray="3 4"/>
          <FocalDot x={0} y={0} z={6} pulse/>
        </>,
      };
    }

    case "starter": {
      // Architectural stacked folios fanning gracefully along z.
      return {
        back: <>
          <DatumBase radius={82} z={-46}/>
          <Solid x={-6} y={8} z={-34} rx={48} ry={34} h={10} r={10}/>
        </>,
        mid: <>
          <Solid x={0} y={2} z={-16} rx={48} ry={34} h={10} r={10}/>
          <Solid x={6} y={-4} z={2} rx={48} ry={34} h={10} r={10}/>
        </>,
        front: <>
          <Solid x={12} y={-10} z={20} rx={48} ry={34} h={10} r={10} accent/>
          <Solid x={-16} y={-10} z={32} rx={12} ry={10} h={4} r={4}/>
          <FocalDot x={34} y={-10} z={34} pulse/>
        </>,
      };
    }

    case "profile": {
      // Sculpted rounded monolith plinth with calibrated orbital rings — clean, grounded, timeless.
      return {
        back: <>
          <DatumBase radius={80} z={-46}/>
          <Disc x={0} y={0} z={-42} radius={46} h={8}/>
        </>,
        mid: <>
          <Solid x={0} y={0} z={-30} rx={28} ry={28} h={34} r={14}/>
          <path d={closedPath(tiltedRing(0, 0, 6, 56, 0.28, -0.18))} fill="none" stroke={INK.lo} strokeWidth="0.95"/>
        </>,
        front: <>
          <Disc x={0} y={0} z={12} radius={16} h={12} accent/>
          <path d={closedPath(tiltedRing(0, 0, 18, 42, -0.26, 0.22))} fill="none" stroke={INK.accentLo} strokeWidth="0.95" strokeDasharray="3 3"/>
          <FocalDot x={0} y={0} z={26} pulse/>
        </>,
      };
    }

    case "agent": {
      // Precision dual-ring gyroscope cradling a suspended rounded core.
      return {
        back: <>
          <DatumBase radius={82} z={-46}/>
          <Disc x={0} y={0} z={-42} radius={34} h={8}/>
        </>,
        mid: <>
          <path d={closedPath(tiltedRing(0, 0, 14, 52, 0.55, 0.15))} fill="none" stroke={INK.hi} strokeWidth="1.15"/>
          <path d={closedPath(tiltedRing(0, 0, 14, 40, -0.48, 0.34))} fill="none" stroke={INK.lo} strokeWidth="1"/>
          <Disc x={0} y={0} z={2} radius={20} h={20} accent/>
        </>,
        front: <>
          <path d={closedPath(tiltedRing(0, 0, 14, 30, 0.22, -0.4))} fill="none" stroke={INK.accentLo} strokeWidth="0.9" strokeDasharray="3 3"/>
          <FocalDot x={0} y={0} z={24} pulse/>
        </>,
      };
    }

    case "skills": {
      // Four precision interlocked modular blades fanning around a central hub.
      return {
        back: <>
          <DatumBase radius={86} z={-46}/>
          <Solid x={-26} y={-22} z={-26} rx={22} ry={16} h={10} r={7}/>
          <Solid x={26} y={-22} z={-22} rx={22} ry={16} h={10} r={7}/>
        </>,
        mid: <>
          <Solid x={-26} y={22} z={-10} rx={22} ry={16} h={10} r={7}/>
          <Solid x={26} y={22} z={-6} rx={22} ry={16} h={10} r={7}/>
        </>,
        front: <>
          <Solid x={0} y={0} z={10} rx={18} ry={18} h={14} r={9} accent/>
          <path d={closedPath(circleRing(0, 0, 18, 44))} fill="none" stroke={INK.lo} strokeWidth="0.85" strokeDasharray="3 4"/>
          <FocalDot x={0} y={0} z={26} pulse/>
        </>,
      };
    }

    case "meet-empty": {
      // Expansive architectural isometric video meeting board: wide neutral slab, 3 crisp neutral participant tiles,
      // ONE luminous emerald active-speaker tile floating slightly higher with camera & voice bars, and minimalist call bar.
      const baseZ = -24;
      const topZ = -14;
      const passiveTiles: readonly { x: number; y: number }[] = [
        { x: -34, y: -24 },
        { x: -34, y: 18 },
        { x: 34, y: 18 },
      ];
      const baseSlabTop = roundedRectRing(0, 0, topZ, 94, 62, 13, 6);
      const baseSlabBottom = roundedRectRing(0, 0, baseZ, 94, 62, 13, 6);
      const baseHull = convexHull([...baseSlabTop, ...baseSlabBottom]);
      const heroZ = topZ + 12;
      const heroTop = roundedRectRing(34, -24, heroZ, 30, 19, 6, 5);
      const heroBot = roundedRectRing(34, -24, topZ + 4, 30, 19, 6, 5);
      const heroHull = convexHull([...heroTop, ...heroBot]);
      return {
        back: <>
          {/* Subtle lower shadow shelf for effortless 3D floating elevation */}
          <path d={closedPath(roundedRectRing(0, 0, baseZ - 10, 86, 54, 12, 5))} fill="none" stroke={DRAFT.soft} strokeWidth="0.9"/>
          {/* Wide architectural tablet slab */}
          <path d={closedPath(baseHull)} fill={DRAFT.surface} stroke={DRAFT.outer} strokeWidth="1.15" strokeLinejoin="round"/>
          <path d={closedPath(baseSlabTop)} fill="none" stroke={DRAFT.inner} strokeWidth="0.9" strokeLinejoin="round"/>
        </>,
        mid: <>
          {/* Three whisper-clean neutral participant video frames */}
          {passiveTiles.map((tile) => (
            <g key={`${tile.x},${tile.y}`}>
              <path d={closedPath(roundedRectRing(tile.x, tile.y, topZ, 28, 17, 5, 4))} fill={DRAFT.surface} stroke={DRAFT.outer} strokeWidth="1"/>
              <PlaneAvatar x={tile.x - 4} y={tile.y} z={topZ} scale={0.78} stroke={DRAFT.inner}/>
              <path d={planeSegment(tile.x - 20, tile.y + 12, tile.x + 2, tile.y + 12, topZ)} stroke={DRAFT.soft} strokeWidth="1" strokeLinecap="round"/>
            </g>
          ))}
          {/* Minimalist bottom in-call control dock */}
          <path d={closedPath(roundedRectRing(0, 47, topZ, 36, 6.5, 6, 4))} fill={DRAFT.surface} stroke={DRAFT.outer} strokeWidth="0.95"/>
          <path d={closedPath(circleRing(-20, 47, topZ, 3.2, 16))} fill="none" stroke={DRAFT.inner} strokeWidth="0.95"/>
          <path d={closedPath(circleRing(-7, 47, topZ, 3.2, 16))} fill="none" stroke={DRAFT.inner} strokeWidth="0.95"/>
          <path d={closedPath(circleRing(6, 47, topZ, 3.2, 16))} fill="none" stroke={DRAFT.inner} strokeWidth="0.95"/>
          <path d={closedPath(roundedRectRing(21, 47, topZ, 6.5, 3, 2.8, 4))} fill={TONES.success.fill} stroke={TONES.success.hi} strokeWidth="1"/>
        </>,
        front: <>
          {/* ONE Hero Accent: elevated emerald active-speaker video tile with crisp video camera + live audio lines */}
          <path d={closedPath(heroHull)} fill={TONES.success.fill} stroke={TONES.success.hi} strokeWidth="1.2" strokeLinejoin="round"/>
          <path d={closedPath(heroTop)} fill="none" stroke={TONES.success.lo} strokeWidth="0.9" strokeLinejoin="round"/>
          <PlaneCamera x={30} y={-24} z={heroZ} scale={0.85} stroke={TONES.success.hi}/>
          <path d={planeSegment(14, -12, 34, -12, heroZ)} stroke={TONES.success.lo} strokeWidth="1.05" strokeLinecap="round"/>
          <FocalDot x={54} y={-36} z={heroZ + 1} tone="success" pulse/>
        </>,
      };
    }

    case "calls-empty": {
      // Expansive architectural isometric Calls sheets: wide clean neutral contact/dialer tray below +
      // ONE floating sky-blue elevated call card above with crisp handset silhouette and acoustic waves.
      const baseZ = -26;
      const topZ = -18;
      const sheetTop = roundedRectRing(-6, 8, topZ, 88, 56, 13, 6);
      const sheetBot = roundedRectRing(-6, 8, baseZ, 88, 56, 13, 6);
      const sheetHull = convexHull([...sheetTop, ...sheetBot]);
      const cardZ = topZ + 22;
      const cardTop = roundedRectRing(14, -12, cardZ, 54, 34, 10, 5);
      const cardBot = roundedRectRing(14, -12, cardZ - 7, 54, 34, 10, 5);
      const cardHull = convexHull([...cardTop, ...cardBot]);
      const rows = [-26, -4, 18];
      return {
        back: <>
          {/* Subtle grounded depth frame */}
          <path d={closedPath(roundedRectRing(-6, 8, baseZ - 10, 82, 50, 12, 5))} fill="none" stroke={DRAFT.soft} strokeWidth="0.9"/>
          {/* Wide crisp neutral contact directory / dialer board */}
          <path d={closedPath(sheetHull)} fill={DRAFT.surface} stroke={DRAFT.outer} strokeWidth="1.15" strokeLinejoin="round"/>
          <path d={closedPath(sheetTop)} fill="none" stroke={DRAFT.inner} strokeWidth="0.9" strokeLinejoin="round"/>
        </>,
        mid: <>
          {/* Minimalist contact list lines on the lower board */}
          {rows.map((ry) => (
            <g key={ry}>
              <path d={closedPath(circleRing(-64, ry + 14, topZ, 7.5, 18))} fill="none" stroke={DRAFT.outer} strokeWidth="1"/>
              <path d={planeSegment(-48, ry + 11, -12, ry + 11, topZ)} stroke={DRAFT.outer} strokeWidth="1.05" strokeLinecap="round"/>
              <path d={planeSegment(-48, ry + 18, -24, ry + 18, topZ)} stroke={DRAFT.soft} strokeWidth="1" strokeLinecap="round"/>
            </g>
          ))}
          {/* Subtle dial-pad dot grid at lower-right */}
          {[28, 42, 56].flatMap((dx) => [30, 42].map((dy) => (
            <path key={`${dx},${dy}`} d={closedPath(circleRing(dx, dy, topZ, 2.2, 12))} fill="none" stroke={DRAFT.inner} strokeWidth="0.95"/>
          )))}
        </>,
        front: <>
          {/* ONE Hero Accent: floating sky-blue isometric active-call card with handset + ringing waves + caller avatar */}
          <path d={closedPath(cardHull)} fill={TONES.primary.fill} stroke={TONES.primary.hi} strokeWidth="1.2" strokeLinejoin="round"/>
          <path d={closedPath(cardTop)} fill="none" stroke={TONES.primary.lo} strokeWidth="0.9" strokeLinejoin="round"/>
          <PlaneAvatar x={-16} y={-14} z={cardZ} scale={0.95} stroke={TONES.primary.hi}/>
          <path d={planeSegment(-28, 6, -4, 6, cardZ)} stroke={TONES.primary.lo} strokeWidth="1.05" strokeLinecap="round"/>
          {/* Crisp handset & concentric ringing arcs on the right side of the hero card */}
          <PlaneHandset x={32} y={-10} z={cardZ} scale={0.92} stroke={TONES.primary.hi}/>
          <path d={openPath(planeArc(30, -12, cardZ, 18, 15, -Math.PI * 0.65, -Math.PI * 0.08, 14))} fill="none" stroke={TONES.primary.hi} strokeWidth="1.05" strokeLinecap="round"/>
          <path d={openPath(planeArc(30, -12, cardZ, 24, 20, -Math.PI * 0.65, -Math.PI * 0.08, 14))} fill="none" stroke={TONES.primary.lo} strokeWidth="0.95" strokeLinecap="round"/>
          <FocalDot x={56} y={-34} z={cardZ + 1} tone="primary" pulse/>
        </>,
      };
    }
  }
}

const prefersReducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Pointer-reactive monochrome isometric Hairline figure (inspired by lucasmarkes/hairline):
 * rounded solids rendered as outer tangent hulls with zero vertical corner edges, crisp hi/lo
 * monochrome strokes, and damped spring pointer physics anchored strictly to the rest-pose frame.
 */
export function HairlineStage({ variant, alive = false, compact = false, frameless = false, interactive = true, className }: HairlineStageProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<SVGGElement>(null);
  const midRef = useRef<SVGGElement>(null);
  const frontRef = useRef<SVGGElement>(null);
  const targetRef = useRef({ x: 0, y: 0 });
  const currentRef = useRef({ x: 0, y: 0 });
  const velocityRef = useRef({ x: 0, y: 0 });
  const frameRef = useRef<number>(0);

  const applyLayers = useCallback((x: number, y: number) => {
    const scale = compact ? 0.55 : 1;
    if (backRef.current) backRef.current.style.transform = `translate3d(${(x * -4 * scale).toFixed(2)}px, ${(y * -3 * scale).toFixed(2)}px, 0)`;
    if (midRef.current) midRef.current.style.transform = `translate3d(${(x * 4 * scale).toFixed(2)}px, ${(y * 3 * scale).toFixed(2)}px, 0)`;
    if (frontRef.current) frontRef.current.style.transform = `translate3d(${(x * 9.5 * scale).toFixed(2)}px, ${(y * 7 * scale).toFixed(2)}px, 0)`;
  }, [compact]);

  const startSpring = useCallback(() => {
    if (frameRef.current) return;
    const step = () => {
      const stiffness = 0.11;
      const damping = 0.78;
      const dx = targetRef.current.x - currentRef.current.x;
      const dy = targetRef.current.y - currentRef.current.y;
      velocityRef.current.x = (velocityRef.current.x + dx * stiffness) * damping;
      velocityRef.current.y = (velocityRef.current.y + dy * stiffness) * damping;
      currentRef.current.x += velocityRef.current.x;
      currentRef.current.y += velocityRef.current.y;
      applyLayers(currentRef.current.x, currentRef.current.y);
      const settled =
        Math.abs(dx) < 0.002 &&
        Math.abs(dy) < 0.002 &&
        Math.abs(velocityRef.current.x) < 0.002 &&
        Math.abs(velocityRef.current.y) < 0.002;
      if (settled) {
        currentRef.current = { ...targetRef.current };
        velocityRef.current = { x: 0, y: 0 };
        applyLayers(currentRef.current.x, currentRef.current.y);
        frameRef.current = 0;
        return;
      }
      frameRef.current = requestAnimationFrame(step);
    };
    frameRef.current = requestAnimationFrame(step);
  }, [applyLayers]);

  useEffect(() => () => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current);
  }, []);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!interactive || event.pointerType === "touch" || prefersReducedMotion()) return;
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    targetRef.current = {
      x: Math.max(-1, Math.min(1, nx)),
      y: Math.max(-1, Math.min(1, ny)),
    };
    startSpring();
  }, [interactive, startSpring]);

  const handlePointerLeave = useCallback(() => {
    targetRef.current = { x: 0, y: 0 };
    if (!prefersReducedMotion()) startSpring();
  }, [startSpring]);

  const layers = buildScene(variant);
  const classes = [
    "atmo-hairline",
    compact ? "atmo-hairline-compact" : "",
    frameless ? "atmo-hairline-frameless" : "",
    alive ? "atmo-hairline-alive" : "",
    className ?? "",
  ].filter(Boolean).join(" ");

  return (
    <div
      ref={stageRef}
      className={classes}
      aria-hidden="true"
      onPointerMove={interactive ? handlePointerMove : undefined}
      onPointerLeave={interactive ? handlePointerLeave : undefined}
    >
      <svg className="atmo-hairline-svg" viewBox="0 0 420 280" role="presentation" focusable="false">
        <g ref={backRef} className="atmo-hairline-layer">{layers.back}</g>
        <g ref={midRef} className="atmo-hairline-layer">{layers.mid}</g>
        <g ref={frontRef} className="atmo-hairline-layer">{layers.front}</g>
      </svg>
    </div>
  );
}

export default HairlineStage;
