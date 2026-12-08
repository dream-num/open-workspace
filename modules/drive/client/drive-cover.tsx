import type { WorkspaceFile } from "@open-workspace/core/files";
import { sharedDriveTheme, type SharedDriveTheme } from "./drive-cover-theme";

function themeArtwork(theme: SharedDriveTheme) {
  switch (theme.motif) {
    case "horizon":
      return <>
        <rect width="240" height="180" fill={theme.sky}/>
        <rect y="94" width="240" height="86" fill={theme.base}/>
        <circle cx="178" cy="54" r="22" fill={theme.highlight}/>
        <path d="M0 104 Q60 80 120 98 T240 94 L240 180 L0 180 Z" fill={theme.mid} fillOpacity="0.85"/>
        <path d="M0 128 Q75 112 150 132 T240 124 L240 180 L0 180 Z" fill={theme.base} fillOpacity="0.92"/>
        <path d="M0 154 Q90 144 170 158 T240 150 L240 180 L0 180 Z" fill={theme.accent} fillOpacity="0.22"/>
      </>;
    case "alpine":
      return <>
        <rect width="240" height="180" fill={theme.sky}/>
        <circle cx="186" cy="46" r="18" fill={theme.highlight} fillOpacity="0.92"/>
        <polygon points="0,180 68,68 148,180" fill={theme.mid}/>
        <polygon points="68,68 92,108 54,116" fill={theme.accent} fillOpacity="0.55"/>
        <polygon points="94,180 166,78 240,180" fill={theme.base}/>
        <polygon points="166,78 190,112 150,120" fill={theme.accent} fillOpacity="0.45"/>
        <polygon points="-10,180 42,112 112,180" fill={theme.base} fillOpacity="0.85"/>
      </>;
    case "botanical":
      return <>
        <rect width="240" height="180" fill={theme.base}/>
        <circle cx="192" cy="44" r="34" fill={theme.highlight} fillOpacity="0.28"/>
        <path d="M-12 180 C18 96 92 64 166 180 Z" fill={theme.sky}/>
        <path d="M74 180 C112 72 192 48 252 132 L252 180 Z" fill={theme.mid} fillOpacity="0.88"/>
        <path d="M126 180 C156 112 204 94 248 140 L248 180 Z" fill={theme.accent} fillOpacity="0.42"/>
        <circle cx="66" cy="54" r="16" fill={theme.accent} fillOpacity="0.3"/>
      </>;
    case "arches":
      return <>
        <rect width="240" height="180" fill={theme.sky}/>
        <circle cx="184" cy="46" r="20" fill={theme.highlight} fillOpacity="0.9"/>
        <path d="M18 180 L18 92 A42 42 0 0 1 102 92 L102 180 Z" fill={theme.base}/>
        <path d="M88 180 L88 106 A38 38 0 0 1 164 106 L164 180 Z" fill={theme.mid}/>
        <path d="M150 180 L150 120 A40 40 0 0 1 230 120 L230 180 Z" fill={theme.accent} fillOpacity="0.72"/>
        <rect y="156" width="240" height="24" fill={theme.base} fillOpacity="0.78"/>
      </>;
    case "cobalt":
      return <>
        <rect width="240" height="180" fill={theme.base}/>
        <circle cx="62" cy="140" r="96" fill={theme.sky}/>
        <circle cx="188" cy="58" r="68" fill={theme.mid} fillOpacity="0.85"/>
        <circle cx="188" cy="58" r="32" fill={theme.highlight} fillOpacity="0.72"/>
        <rect x="28" y="28" width="64" height="64" rx="14" fill={theme.accent} fillOpacity="0.28"/>
        <path d="M116 180 A76 76 0 0 1 240 122 L240 180 Z" fill={theme.accent} fillOpacity="0.32"/>
      </>;
    case "nocturne":
      return <>
        <rect width="240" height="180" fill={theme.base}/>
        <circle cx="182" cy="48" r="20" fill={theme.highlight} fillOpacity="0.88"/>
        <circle cx="48" cy="36" r="3" fill={theme.accent} fillOpacity="0.8"/>
        <circle cx="96" cy="54" r="2.2" fill={theme.accent} fillOpacity="0.65"/>
        <circle cx="134" cy="30" r="2.5" fill={theme.accent} fillOpacity="0.75"/>
        <path d="M0 116 C64 78 140 126 240 94 L240 180 L0 180 Z" fill={theme.sky}/>
        <path d="M0 142 C82 114 156 154 240 128 L240 180 L0 180 Z" fill={theme.mid} fillOpacity="0.82"/>
        <path d="M0 162 C70 150 156 172 240 154 L240 180 L0 180 Z" fill={theme.accent} fillOpacity="0.28"/>
      </>;
    case "dunes":
      return <>
        <rect width="240" height="180" fill={theme.sky}/>
        <circle cx="64" cy="48" r="22" fill={theme.highlight}/>
        <path d="M0 112 Q88 64 172 108 T240 98 L240 180 L0 180 Z" fill={theme.mid}/>
        <path d="M0 134 Q112 96 240 142 L240 180 L0 180 Z" fill={theme.base} fillOpacity="0.9"/>
        <path d="M0 156 Q96 138 190 166 T240 158 L240 180 L0 180 Z" fill={theme.accent} fillOpacity="0.34"/>
      </>;
    case "harbor":
      return <>
        <rect width="240" height="180" fill={theme.sky}/>
        <circle cx="184" cy="48" r="19" fill={theme.highlight}/>
        <polygon points="56,126 98,54 98,126" fill={theme.accent} fillOpacity="0.85"/>
        <polygon points="104,126 104,74 134,126" fill={theme.highlight} fillOpacity="0.75"/>
        <rect y="124" width="240" height="56" fill={theme.base}/>
        <path d="M0 138 Q60 126 120 138 T240 136 L240 180 L0 180 Z" fill={theme.mid} fillOpacity="0.5"/>
        <path d="M0 158 Q60 148 120 158 T240 156 L240 180 L0 180 Z" fill={theme.accent} fillOpacity="0.24"/>
      </>;
  }
}

/** Full-bleed cover artwork for a Shared drive card in Grid view. */
export function SharedDriveCover({ file }: { file: Pick<WorkspaceFile, "id" | "name"> }) {
  const theme = sharedDriveTheme(file.id || file.name);
  return (
    <span className="dr-drive-cover" data-drive-theme={theme.id} aria-hidden="true">
      <svg viewBox="0 0 240 180" preserveAspectRatio="xMidYMid slice" focusable="false">
        {themeArtwork(theme)}
      </svg>
    </span>
  );
}

/** 24px circular cover thumbnail for a Shared drive row in List view and its root header. */
export function SharedDrivePicture({ file }: { file: Pick<WorkspaceFile, "id" | "name"> }) {
  const theme = sharedDriveTheme(file.id || file.name);
  return (
    <span className="dr-drive-picture" data-drive-theme={theme.id} aria-hidden="true">
      <svg viewBox="0 0 240 180" preserveAspectRatio="xMidYMid slice" focusable="false">
        {themeArtwork(theme)}
      </svg>
    </span>
  );
}
