/**
 * Deterministic built-in cover themes for Shared drives.
 *
 * Each theme supplies a cohesive editorial palette (base, sky/field, mid-layer,
 * foreground accent, highlight) so a shared drive renders as a recognizable
 * cover card in Grid view and a matching 24px circular thumbnail in List view
 * and its root header, without shipping bitmap assets.
 */
export interface SharedDriveTheme {
  readonly id: string;
  readonly base: string;
  readonly sky: string;
  readonly mid: string;
  readonly accent: string;
  readonly highlight: string;
  readonly motif: "horizon" | "alpine" | "botanical" | "arches" | "cobalt" | "nocturne" | "dunes" | "harbor";
}

export const SHARED_DRIVE_THEMES: readonly SharedDriveTheme[] = [
  {
    id: "coastal-horizon",
    base: "#173c56",
    sky: "#3b7ea1",
    mid: "#62b6cb",
    accent: "#bee9e8",
    highlight: "#f6d58e",
    motif: "horizon",
  },
  {
    id: "alpine-dusk",
    base: "#24315a",
    sky: "#4b659e",
    mid: "#7d98c9",
    accent: "#c5d6f0",
    highlight: "#f4b998",
    motif: "alpine",
  },
  {
    id: "botanical-sage",
    base: "#1d453b",
    sky: "#3d7a68",
    mid: "#6fa68a",
    accent: "#b7dbc2",
    highlight: "#e9dfa3",
    motif: "botanical",
  },
  {
    id: "terracotta-arches",
    base: "#7a3225",
    sky: "#b55a44",
    mid: "#dc8c6c",
    accent: "#f3c7ae",
    highlight: "#fae3c6",
    motif: "arches",
  },
  {
    id: "cobalt-geometry",
    base: "#17387a",
    sky: "#2f62bf",
    mid: "#6095ec",
    accent: "#b4d0fc",
    highlight: "#9be3d8",
    motif: "cobalt",
  },
  {
    id: "plum-nocturne",
    base: "#432245",
    sky: "#73427a",
    mid: "#a26ea8",
    accent: "#d8b4dd",
    highlight: "#f7d1b6",
    motif: "nocturne",
  },
  {
    id: "amber-dunes",
    base: "#6e4414",
    sky: "#a86e24",
    mid: "#d69c46",
    accent: "#f2cf88",
    highlight: "#fae8ba",
    motif: "dunes",
  },
  {
    id: "harbor-teal",
    base: "#114857",
    sky: "#24768a",
    mid: "#4ea8c0",
    accent: "#a8dce8",
    highlight: "#f4c095",
    motif: "harbor",
  },
] as const;

/** FNV-1a 32-bit hash over a drive's stable id (or name fallback) to pick a theme. */
export function sharedDriveTheme(key: string): SharedDriveTheme {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const index = (hash >>> 0) % SHARED_DRIVE_THEMES.length;
  return SHARED_DRIVE_THEMES[index]!;
}
