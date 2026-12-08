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
  | "skills";

export interface HairlineStageProps {
  variant: HairlineVariant;
  /** Activates subtle harmonic node luminance when an AI model answers. */
  alive?: boolean;
  /** Tighter 16:10 framing for sidebar rails. */
  compact?: boolean;
  /** Enables damped 2.5D pointer parallax on fine-pointer devices. */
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
    +(cx + (x - y) * COS30).toFixed(1),
    +(cy + (x + y) * SIN30 - z).toFixed(1),
  ];
}

const pts = (list: Pt[]) => list.map(([x, y]) => `${x},${y}`).join(" ");

/** Isometric top face polygon centered at (x, y, z) with half-sizes rx, ry. */
function isoPlane(x: number, y: number, z: number, rx: number, ry = rx): string {
  return pts([
    isoPoint(x - rx, y - ry, z),
    isoPoint(x + rx, y - ry, z),
    isoPoint(x + rx, y + ry, z),
    isoPoint(x - rx, y + ry, z),
  ]);
}

/** Three visible faces of an isometric architectural prism. */
function isoBoxFaces(x: number, y: number, z: number, rx: number, ry: number, h: number) {
  const top = isoPlane(x, y, z + h, rx, ry);
  const left = pts([
    isoPoint(x - rx, y + ry, z + h),
    isoPoint(x + rx, y + ry, z + h),
    isoPoint(x + rx, y + ry, z),
    isoPoint(x - rx, y + ry, z),
  ]);
  const right = pts([
    isoPoint(x + rx, y - ry, z + h),
    isoPoint(x + rx, y + ry, z + h),
    isoPoint(x + rx, y + ry, z),
    isoPoint(x + rx, y - ry, z),
  ]);
  return { top, left, right };
}

/** Smooth isometric circle approximated as a 28-point closed polygon on horizontal plane z. */
function isoRing(cx: number, cy: number, z: number, radius: number, segments = 28): string {
  const points: Pt[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    points.push(isoPoint(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, z));
  }
  return pts(points);
}

/** Palette helpers strictly backed by --ow-* semantic tokens. */
const TONE = {
  grid: "color-mix(in srgb, var(--ow-color-outline-variant) 72%, transparent)",
  hair: "color-mix(in srgb, var(--ow-color-on-surface) 24%, transparent)",
  hairStrong: "color-mix(in srgb, var(--ow-color-on-surface) 40%, transparent)",
  primary: "var(--ow-color-primary)",
  primarySoft: "color-mix(in srgb, var(--ow-color-primary) 54%, transparent)",
  primaryWash: "color-mix(in srgb, var(--ow-color-primary) 11%, transparent)",
  primaryFill: "color-mix(in srgb, var(--ow-color-primary) 18%, transparent)",
  secondary: "var(--ow-color-secondary)",
  secondarySoft: "color-mix(in srgb, var(--ow-color-secondary) 56%, transparent)",
  secondaryWash: "color-mix(in srgb, var(--ow-color-secondary) 12%, transparent)",
  tertiary: "var(--ow-color-tertiary)",
  tertiarySoft: "color-mix(in srgb, var(--ow-color-tertiary) 52%, transparent)",
  tertiaryWash: "color-mix(in srgb, var(--ow-color-tertiary) 12%, transparent)",
  surfaceGlass: "color-mix(in srgb, var(--ow-color-surface) 58%, transparent)",
  surfaceSide: "color-mix(in srgb, var(--ow-color-surface-container) 48%, transparent)",
} as const;

function GridPlane({ size = 84, step = 28, z = -44 }: { size?: number; step?: number; z?: number }) {
  const lines: ReactNode[] = [];
  for (let v = -size; v <= size; v += step) {
    const [x1, y1] = isoPoint(v, -size, z);
    const [x2, y2] = isoPoint(v, size, z);
    const [x3, y3] = isoPoint(-size, v, z);
    const [x4, y4] = isoPoint(size, v, z);
    lines.push(
      <line key={`x-${v}`} x1={x1} y1={y1} x2={x2} y2={y2} stroke={TONE.grid} strokeWidth="0.85"/>,
      <line key={`y-${v}`} x1={x3} y1={y3} x2={x4} y2={y4} stroke={TONE.grid} strokeWidth="0.85"/>,
    );
  }
  return <g>
    <polygon points={isoPlane(0, 0, z, size, size)} fill={TONE.surfaceGlass} fillOpacity="0.45" stroke={TONE.hair} strokeWidth="0.9"/>
    {lines}
  </g>;
}

function Box({ x, y, z, rx, ry, h, accent = "neutral", dashed = false }: {
  x: number; y: number; z: number; rx: number; ry: number; h: number;
  accent?: "neutral" | "primary" | "secondary" | "tertiary"; dashed?: boolean;
}) {
  const faces = isoBoxFaces(x, y, z, rx, ry, h);
  const stroke = accent === "primary" ? TONE.primarySoft : accent === "secondary" ? TONE.secondarySoft : accent === "tertiary" ? TONE.tertiarySoft : TONE.hairStrong;
  const topFill = accent === "primary" ? TONE.primaryFill : accent === "secondary" ? TONE.secondaryWash : accent === "tertiary" ? TONE.tertiaryWash : TONE.surfaceGlass;
  const sideFill = accent === "primary" ? TONE.primaryWash : TONE.surfaceSide;
  const dash = dashed ? "3 3" : undefined;
  return <g>
    <polygon points={faces.left} fill={sideFill} stroke={stroke} strokeWidth="1" strokeDasharray={dash} strokeLinejoin="round"/>
    <polygon points={faces.right} fill={TONE.surfaceGlass} stroke={stroke} strokeWidth="1" strokeDasharray={dash} strokeLinejoin="round"/>
    <polygon points={faces.top} fill={topFill} stroke={stroke} strokeWidth="1.15" strokeDasharray={dash} strokeLinejoin="round"/>
  </g>;
}

function Node({ x, y, z, tone = "primary", r = 3.2, pulse = false }: {
  x: number; y: number; z: number; tone?: "primary" | "secondary" | "tertiary"; r?: number; pulse?: boolean;
}) {
  const [px, py] = isoPoint(x, y, z);
  const color = tone === "secondary" ? TONE.secondary : tone === "tertiary" ? TONE.tertiary : TONE.primary;
  return <g className={pulse ? "atmo-hairline-node atmo-hairline-pulse" : "atmo-hairline-node"}>
    <circle cx={px} cy={py} r={r * 2.5} fill={color} fillOpacity="0.16"/>
    <circle cx={px} cy={py} r={r} fill={color}/>
  </g>;
}

function Connector({ from, to, tone = "primary", dashed = false }: {
  from: readonly [number, number, number]; to: readonly [number, number, number];
  tone?: "primary" | "secondary" | "tertiary" | "hair"; dashed?: boolean;
}) {
  const [x1, y1] = isoPoint(from[0], from[1], from[2]);
  const [x2, y2] = isoPoint(to[0], to[1], to[2]);
  const stroke = tone === "secondary" ? TONE.secondarySoft : tone === "tertiary" ? TONE.tertiarySoft : tone === "hair" ? TONE.hair : TONE.primarySoft;
  return <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={stroke} strokeWidth="1.1" strokeDasharray={dashed ? "3 3" : undefined}/>;
}

export interface SceneLayers {
  back: ReactNode;
  mid: ReactNode;
  front: ReactNode;
}

/** Builds the three parallax depth layers for each architectural scene variant. */
export function buildScene(variant: HairlineVariant): SceneLayers {
  switch (variant) {
    case "portal": {
      const datum: readonly [number, number][] = [[-52, -52], [52, -52], [52, 52], [-52, 52]];
      return {
        back: <>
          <GridPlane size={84} step={28} z={-46}/>
          {datum.map(([dx, dy], i) => (
            <Connector key={i} from={[dx, dy, -46]} to={[dx, dy, 48]} tone="hair" dashed/>
          ))}
        </>,
        mid: <>
          <polygon points={isoPlane(0, 0, -14, 64, 64)} fill={TONE.surfaceGlass} stroke={TONE.hairStrong} strokeWidth="1"/>
          <polygon points={isoPlane(0, 0, 14, 54, 54)} fill={TONE.secondaryWash} stroke={TONE.secondarySoft} strokeWidth="1.05"/>
          <polygon points={isoPlane(0, 0, 40, 44, 44)} fill={TONE.primaryWash} stroke={TONE.primarySoft} strokeWidth="1.15"/>
          <Box x={-26} y={24} z={-14} rx={12} ry={12} h={10} accent="neutral"/>
          <Box x={28} y={-24} z={14} rx={10} ry={10} h={12} accent="secondary"/>
        </>,
        front: <>
          <Box x={0} y={0} z={34} rx={20} ry={20} h={24} accent="primary"/>
          <polygon points={isoRing(0, 0, 46, 56)} fill="none" stroke={TONE.primarySoft} strokeWidth="0.9" strokeDasharray="4 4"/>
          <Node x={0} y={0} z={58} tone="primary" r={3.6} pulse/>
          <Node x={52} y={-52} z={40} tone="secondary" r={2.8}/>
          <Node x={-52} y={52} z={14} tone="tertiary" r={2.8}/>
          <Node x={52} y={52} z={-14} tone="primary" r={2.5}/>
        </>,
      };
    }

    case "models": {
      const arc = (zLift: number, tone: string, width: number) => {
        const [x1, y1] = isoPoint(-46, 0, 26);
        const [mx, my] = isoPoint(0, 0, 26 + zLift);
        const [x2, y2] = isoPoint(46, 0, 26);
        return <path d={`M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}`} fill="none" stroke={tone} strokeWidth={width}/>;
      };
      return {
        back: <>
          <GridPlane size={84} step={28} z={-42}/>
          <polygon points={isoPlane(-48, 0, -40, 28, 28)} fill={TONE.surfaceGlass} stroke={TONE.hairStrong} strokeWidth="1"/>
          <polygon points={isoPlane(48, 0, -40, 28, 28)} fill={TONE.primaryWash} stroke={TONE.primarySoft} strokeWidth="1"/>
        </>,
        mid: <>
          <Box x={-48} y={0} z={-38} rx={20} ry={20} h={16} accent="neutral"/>
          <Box x={-48} y={0} z={-18} rx={18} ry={18} h={16} accent="neutral"/>
          <Box x={-48} y={0} z={2} rx={16} ry={16} h={20} accent="secondary"/>
          <Box x={48} y={0} z={-38} rx={20} ry={20} h={22} accent="primary"/>
          <Box x={48} y={0} z={-12} rx={16} ry={16} h={22} accent="primary"/>
          <Box x={48} y={0} z={14} rx={12} ry={12} h={20} accent="tertiary"/>
        </>,
        front: <>
          {arc(38, TONE.primary, 1.35)}
          {arc(18, TONE.secondarySoft, 1.05)}
          {arc(-6, TONE.tertiarySoft, 0.95)}
          <Box x={0} y={0} z={44} rx={10} ry={10} h={12} accent="primary"/>
          <Node x={0} y={0} z={56} tone="primary" r={3.8} pulse/>
          <Node x={-48} y={0} z={22} tone="secondary" r={3}/>
          <Node x={48} y={0} z={34} tone="tertiary" r={3}/>
        </>,
      };
    }

    case "speech": {
      const bars = [-60, -40, -20, 0, 20, 40, 60];
      const heights = [18, 34, 52, 68, 48, 30, 16];
      const wavePts = bars.map((x, i) => isoPoint(x, 0, -18 + heights[i] + 8));
      const wavePath = wavePts.map(([px, py], i) => `${i === 0 ? "M" : "L"} ${px} ${py}`).join(" ");
      return {
        back: <>
          <polygon points={isoRing(0, 0, -34, 92)} fill={TONE.surfaceGlass} fillOpacity="0.4" stroke={TONE.grid} strokeWidth="0.9"/>
          <polygon points={isoRing(0, 0, -34, 68)} fill="none" stroke={TONE.hair} strokeWidth="0.9"/>
          <polygon points={isoRing(0, 0, -34, 42)} fill={TONE.primaryWash} stroke={TONE.primarySoft} strokeWidth="1" strokeDasharray="3 3"/>
        </>,
        mid: <>
          {bars.map((x, i) => (
            <Box
              key={x}
              x={x}
              y={0}
              z={-24}
              rx={5.5}
              ry={12}
              h={heights[i]}
              accent={i === 3 ? "primary" : i === 2 || i === 4 ? "secondary" : "neutral"}
            />
          ))}
        </>,
        front: <>
          <path d={wavePath} fill="none" stroke={TONE.primary} strokeWidth="1.4"/>
          <polygon points={isoRing(0, 0, 32, 26)} fill="none" stroke={TONE.secondarySoft} strokeWidth="1"/>
          <Node x={0} y={0} z={58} tone="primary" r={3.6} pulse/>
          <Node x={-20} y={0} z={42} tone="secondary" r={2.8}/>
          <Node x={20} y={0} z={38} tone="tertiary" r={2.8}/>
        </>,
      };
    }

    case "features": {
      const coords = [-38, 0, 38];
      const active = new Set(["-38,0", "0,-38", "0,0", "38,0"]);
      return {
        back: <>
          <GridPlane size={76} step={38} z={-36}/>
        </>,
        mid: <>
          {coords.flatMap((gx) => coords.map((gy) => {
            const key = `${gx},${gy}`;
            const raised = active.has(key);
            const accent = key === "0,0" ? "primary" : raised ? "secondary" : "neutral";
            return <Box
              key={key}
              x={gx}
              y={gy}
              z={raised ? -8 : -32}
              rx={13}
              ry={13}
              h={raised ? 22 : 8}
              accent={accent}
            />;
          }))}
        </>,
        front: <>
          <Connector from={[-38, 0, 14]} to={[0, 0, 14]} tone="primary"/>
          <Connector from={[0, -38, 14]} to={[0, 0, 14]} tone="secondary"/>
          <Connector from={[38, 0, 14]} to={[0, 0, 14]} tone="tertiary"/>
          <Node x={0} y={0} z={14} tone="primary" r={4} pulse/>
          <Node x={-38} y={0} z={14} tone="secondary" r={2.8}/>
          <Node x={0} y={-38} z={14} tone="secondary" r={2.8}/>
          <Node x={38} y={0} z={14} tone="tertiary" r={2.8}/>
        </>,
      };
    }

    case "starter": {
      const card = (x: number, y: number, z: number, h: number, accent: "primary" | "secondary" | "tertiary") => {
        const p = pts([
          isoPoint(x - 16, y, z),
          isoPoint(x + 16, y, z),
          isoPoint(x + 16, y, z + h),
          isoPoint(x - 16, y, z + h),
        ]);
        const stroke = accent === "primary" ? TONE.primarySoft : accent === "secondary" ? TONE.secondarySoft : TONE.tertiarySoft;
        const fill = accent === "primary" ? TONE.primaryWash : accent === "secondary" ? TONE.secondaryWash : TONE.tertiaryWash;
        return <g key={`${x}-${y}`}>
          <polygon points={p} fill={fill} stroke={stroke} strokeWidth="1.2" strokeLinejoin="round"/>
          <Connector from={[x - 10, y, z + h - 10]} to={[x + 10, y, z + h - 10]} tone={accent}/>
          <Connector from={[x - 10, y, z + h - 18]} to={[x + 6, y, z + h - 18]} tone="hair"/>
          <Connector from={[x - 10, y, z + h - 26]} to={[x + 8, y, z + h - 26]} tone="hair"/>
        </g>;
      };
      return {
        back: <>
          <GridPlane size={80} step={26} z={-40}/>
        </>,
        mid: <>
          <Box x={0} y={0} z={-38} rx={58} ry={46} h={8} accent="neutral"/>
          {card(-24, -22, -24, 52, "secondary")}
          {card(0, 0, -18, 60, "primary")}
          {card(26, 22, -24, 48, "tertiary")}
        </>,
        front: <>
          <polygon points={isoRing(0, 0, 52, 42)} fill="none" stroke={TONE.primarySoft} strokeWidth="0.95" strokeDasharray="3 4"/>
          <Node x={0} y={0} z={52} tone="primary" r={3.8} pulse/>
          <Node x={-24} y={-22} z={28} tone="secondary" r={2.8}/>
          <Node x={26} y={22} z={24} tone="tertiary" r={2.8}/>
        </>,
      };
    }

    case "profile": {
      return {
        back: <>
          <GridPlane size={76} step={25} z={-44}/>
          <polygon points={isoRing(0, 0, -40, 64)} fill="none" stroke={TONE.hair} strokeWidth="0.9"/>
        </>,
        mid: <>
          <Box x={0} y={0} z={-42} rx={44} ry={44} h={10} accent="neutral"/>
          <Box x={0} y={0} z={-32} rx={30} ry={30} h={14} accent="secondary"/>
          <Box x={0} y={0} z={-16} rx={20} ry={20} h={46} accent="primary"/>
        </>,
        front: <>
          <polygon points={isoRing(0, 0, 44, 34)} fill={TONE.primaryWash} stroke={TONE.primary} strokeWidth="1.2"/>
          <polygon points={isoRing(0, 0, 44, 18)} fill="none" stroke={TONE.secondarySoft} strokeWidth="1"/>
          <Connector from={[-34, 0, 44]} to={[34, 0, 44]} tone="hair" dashed/>
          <Connector from={[0, -34, 44]} to={[0, 34, 44]} tone="hair" dashed/>
          <Node x={0} y={0} z={44} tone="primary" r={3.8} pulse/>
          <Node x={34} y={0} z={44} tone="secondary" r={2.6}/>
          <Node x={-34} y={0} z={44} tone="tertiary" r={2.6}/>
        </>,
      };
    }

    case "agent": {
      const top = isoPoint(0, 0, 60);
      const bottom = isoPoint(0, 0, -4);
      const e1 = isoPoint(26, 0, 28);
      const e2 = isoPoint(0, 26, 28);
      const e3 = isoPoint(-26, 0, 28);
      const e4 = isoPoint(0, -26, 28);
      const satellites: readonly [number, number, number, "primary" | "secondary" | "tertiary"][] = [
        [-52, -32, 18, "secondary"],
        [52, -28, 30, "tertiary"],
        [48, 36, 10, "primary"],
        [-48, 34, 24, "secondary"],
      ];
      return {
        back: <>
          <polygon points={isoRing(0, 0, -34, 84)} fill={TONE.surfaceGlass} fillOpacity="0.4" stroke={TONE.grid} strokeWidth="0.9"/>
          <polygon points={isoRing(0, 0, -34, 52)} fill="none" stroke={TONE.hair} strokeWidth="1" strokeDasharray="3 3"/>
          <Connector from={[-84, 0, -34]} to={[84, 0, -34]} tone="hair"/>
          <Connector from={[0, -84, -34]} to={[0, 84, -34]} tone="hair"/>
        </>,
        mid: <>
          {satellites.map(([sx, sy, sz, tone], i) => (
            <g key={i}>
              <Connector from={[0, 0, 28]} to={[sx, sy, sz]} tone="hair" dashed/>
              <Box x={sx} y={sy} z={sz - 6} rx={9} ry={9} h={12} accent={tone}/>
            </g>
          ))}
          <polygon points={pts([top, e1, e2])} fill={TONE.primaryFill} stroke={TONE.primary} strokeWidth="1.2" strokeLinejoin="round"/>
          <polygon points={pts([top, e2, e3])} fill={TONE.secondaryWash} stroke={TONE.primarySoft} strokeWidth="1.1" strokeLinejoin="round"/>
          <polygon points={pts([top, e4, e1])} fill={TONE.tertiaryWash} stroke={TONE.primarySoft} strokeWidth="1.1" strokeLinejoin="round"/>
          <polygon points={pts([bottom, e1, e2])} fill={TONE.primaryWash} stroke={TONE.primarySoft} strokeWidth="1.05" strokeLinejoin="round"/>
          <polygon points={pts([bottom, e2, e3])} fill={TONE.surfaceGlass} stroke={TONE.hairStrong} strokeWidth="1" strokeLinejoin="round"/>
        </>,
        front: <>
          <polygon points={isoRing(0, 0, 28, 42)} fill="none" stroke={TONE.primarySoft} strokeWidth="1"/>
          <Node x={0} y={0} z={60} tone="primary" r={3.8} pulse/>
          <Node x={0} y={0} z={28} tone="secondary" r={3} pulse/>
          {satellites.map(([sx, sy, sz, tone], i) => (
            <Node key={i} x={sx} y={sy} z={sz + 6} tone={tone} r={2.5}/>
          ))}
        </>,
      };
    }

    case "skills": {
      const nodes: readonly [number, number, number, "primary" | "secondary" | "tertiary" | "neutral"][] = [
        [-54, -22, 6, "secondary"],
        [-14, -56, 20, "primary"],
        [52, -26, 14, "tertiary"],
        [46, 38, -2, "secondary"],
        [-42, 42, 10, "neutral"],
      ];
      return {
        back: <>
          <GridPlane size={80} step={26} z={-42}/>
          <polygon points={isoRing(0, 0, -40, 62, 6)} fill={TONE.primaryWash} stroke={TONE.primarySoft} strokeWidth="0.95"/>
        </>,
        mid: <>
          <Box x={0} y={0} z={-16} rx={16} ry={16} h={34} accent="primary"/>
          {nodes.map(([nx, ny, nz, accent], i) => (
            <g key={i}>
              <Connector from={[0, 0, 4]} to={[nx, ny, nz + 6]} tone={accent === "neutral" ? "hair" : accent}/>
              <Box x={nx} y={ny} z={nz - 8} rx={11} ry={11} h={14} accent={accent}/>
            </g>
          ))}
        </>,
        front: <>
          <Node x={0} y={0} z={18} tone="primary" r={4} pulse/>
          {nodes.map(([nx, ny, nz, accent], i) => (
            <Node key={i} x={nx} y={ny} z={nz + 6} tone={accent === "neutral" ? "primary" : accent} r={2.8} pulse={i === 1}/>
          ))}
        </>,
      };
    }
  }
}

const prefersReducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Pure SVG interactive isometric 3D architectural line-art stage with damped 2.5D pointer parallax.
 * Zero WebGL/Three.js overhead; stops rAF immediately when settled or under `prefers-reduced-motion: reduce`.
 */
export default function HairlineStage({ variant, alive = false, compact = false, interactive = true, className }: HairlineStageProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<SVGGElement>(null);
  const midRef = useRef<SVGGElement>(null);
  const frontRef = useRef<SVGGElement>(null);
  const animRef = useRef({ raf: 0, cx: 0, cy: 0, tx: 0, ty: 0 });

  const applyLayers = useCallback((x: number, y: number) => {
    const set = (el: SVGGElement | null, depth: number) => {
      if (!el) return;
      el.style.transform = x === 0 && y === 0 ? "" : `translate3d(${(x * depth).toFixed(2)}px, ${(y * depth).toFixed(2)}px, 0)`;
    };
    set(backRef.current, -4);
    set(midRef.current, 8);
    set(frontRef.current, 16);
  }, []);

  const stopLoop = useCallback((reset = false) => {
    const anim = animRef.current;
    if (anim.raf) {
      cancelAnimationFrame(anim.raf);
      anim.raf = 0;
    }
    if (reset) {
      anim.cx = 0;
      anim.cy = 0;
      anim.tx = 0;
      anim.ty = 0;
      applyLayers(0, 0);
    }
  }, [applyLayers]);

  const kickLoop = useCallback(() => {
    const anim = animRef.current;
    if (anim.raf || prefersReducedMotion()) return;
    const step = () => {
      if (prefersReducedMotion()) {
        stopLoop(true);
        return;
      }
      anim.cx += (anim.tx - anim.cx) * 0.1;
      anim.cy += (anim.ty - anim.cy) * 0.1;
      if (Math.abs(anim.tx - anim.cx) < 0.002 && Math.abs(anim.ty - anim.cy) < 0.002) {
        anim.cx = anim.tx;
        anim.cy = anim.ty;
        applyLayers(anim.cx, anim.cy);
        anim.raf = 0;
        return;
      }
      applyLayers(anim.cx, anim.cy);
      anim.raf = requestAnimationFrame(step);
    };
    anim.raf = requestAnimationFrame(step);
  }, [applyLayers, stopLoop]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => {
      if (media.matches) stopLoop(true);
    };
    media.addEventListener?.("change", onChange);
    return () => {
      media.removeEventListener?.("change", onChange);
      stopLoop(false);
    };
  }, [stopLoop]);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!interactive || event.pointerType === "touch" || prefersReducedMotion()) return;
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    animRef.current.tx = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    animRef.current.ty = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    kickLoop();
  }, [interactive, kickLoop]);

  const handlePointerLeave = useCallback(() => {
    animRef.current.tx = 0;
    animRef.current.ty = 0;
    kickLoop();
  }, [kickLoop]);

  const scene = buildScene(variant);
  const classes = [
    "atmo-hairline",
    compact ? "atmo-hairline-compact" : "",
    alive ? "atmo-hairline-alive" : "",
    className ?? "",
  ].filter(Boolean).join(" ");

  return <div
    ref={stageRef}
    className={classes}
    aria-hidden="true"
    onPointerMove={interactive ? handlePointerMove : undefined}
    onPointerLeave={interactive ? handlePointerLeave : undefined}
  >
    <svg className="atmo-hairline-svg" viewBox="0 0 420 280" fill="none" role="presentation">
      <g ref={backRef} className="atmo-hairline-layer">{scene.back}</g>
      <g ref={midRef} className="atmo-hairline-layer">{scene.mid}</g>
      <g ref={frontRef} className="atmo-hairline-layer">{scene.front}</g>
    </svg>
  </div>;
}
