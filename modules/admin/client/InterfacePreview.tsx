import { useT } from "@open-workspace/client-core/i18n";

interface SlackThemeTokens {
  chrome: string;
  onChrome: string;
  sidebar: string;
  onSidebar: string;
  selected: string;
  onSelected: string;
  sheet: string;
  aside: string;
  cardBg: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  accentSoft: string;
  composerBg: string;
}

const SLACK_PALETTES: Record<string, { light: SlackThemeTokens; dark: SlackThemeTokens }> = {
  blue: {
    light: {
      chrome: "#1D3C5C", onChrome: "#FFFFFF", sidebar: "#24486D", onSidebar: "#E8F1FA",
      selected: "#D6E7F8", onSelected: "#0F2740", sheet: "#FFFFFF", aside: "#FFFFFF",
      cardBg: "#F8F8F8", border: "#E5E7EB", text: "#1D1C1D", muted: "#616061",
      accent: "#1264A3", accentSoft: "#E9F0F8", composerBg: "#F8F8F8",
    },
    dark: {
      chrome: "#0F2236", onChrome: "#EBF3FC", sidebar: "#152C44", onSidebar: "#C9DCF0",
      selected: "#1F5C99", onSelected: "#FFFFFF", sheet: "#1A1D21", aside: "#1A1D21",
      cardBg: "#222529", border: "#35373B", text: "#D1D2D3", muted: "#ABABAD",
      accent: "#7AB8F5", accentSoft: "#1B334D", composerBg: "#222529",
    },
  },
  slate: {
    light: {
      chrome: "#ECEEF1", onChrome: "#1D1C1D", sidebar: "#F6F7F9", onSidebar: "#1D1C1D",
      selected: "#2C323B", onSelected: "#FFFFFF", sheet: "#FFFFFF", aside: "#FFFFFF",
      cardBg: "#F8F8F8", border: "#E5E7EB", text: "#1D1C1D", muted: "#616061",
      accent: "#1264A3", accentSoft: "#E9F0F8", composerBg: "#F8F8F8",
    },
    dark: {
      chrome: "#121417", onChrome: "#ECEDEE", sidebar: "#181B20", onSidebar: "#D1D2D3",
      selected: "#2C323B", onSelected: "#FFFFFF", sheet: "#1A1D21", aside: "#1A1D21",
      cardBg: "#222529", border: "#35373B", text: "#D1D2D3", muted: "#ABABAD",
      accent: "#84AFD9", accentSoft: "#22272E", composerBg: "#222529",
    },
  },
  emerald: {
    light: {
      chrome: "#113B2E", onChrome: "#FFFFFF", sidebar: "#174D3C", onSidebar: "#E6F6F0",
      selected: "#D4F1E4", onSelected: "#0A2B20", sheet: "#FFFFFF", aside: "#FFFFFF",
      cardBg: "#F8F8F8", border: "#E5E7EB", text: "#1D1C1D", muted: "#616061",
      accent: "#007A5A", accentSoft: "#E4F5EE", composerBg: "#F8F8F8",
    },
    dark: {
      chrome: "#0B241D", onChrome: "#E7F7F0", sidebar: "#103228", onSidebar: "#CBEADF",
      selected: "#17684F", onSelected: "#FFFFFF", sheet: "#1A1D21", aside: "#1A1D21",
      cardBg: "#222529", border: "#35373B", text: "#D1D2D3", muted: "#ABABAD",
      accent: "#5FD1A7", accentSoft: "#12382C", composerBg: "#222529",
    },
  },
  plum: {
    light: {
      chrome: "#3F0E40", onChrome: "#FFFFFF", sidebar: "#4D184F", onSidebar: "#F5EBF5",
      selected: "#F0D9F1", onSelected: "#2E0830", sheet: "#FFFFFF", aside: "#FFFFFF",
      cardBg: "#F8F8F8", border: "#E5E7EB", text: "#1D1C1D", muted: "#616061",
      accent: "#6F2A72", accentSoft: "#F5EAF6", composerBg: "#F8F8F8",
    },
    dark: {
      chrome: "#1C091D", onChrome: "#F7EDF7", sidebar: "#271029", onSidebar: "#E5CFE6",
      selected: "#6A246C", onSelected: "#FFFFFF", sheet: "#1A1D21", aside: "#1A1D21",
      cardBg: "#222529", border: "#35373B", text: "#D1D2D3", muted: "#ABABAD",
      accent: "#D8B4FE", accentSoft: "#361438", composerBg: "#222529",
    },
  },
};

function GoogleMiniature({ dark }: { dark: boolean }) {
  const page = dark ? "#1B1B1B" : "#F8FAFD";
  const surface = dark ? "#131314" : "#FFFFFF";
  const search = dark ? "#282A2C" : "#E9EEF6";
  const card = dark ? "#1E1F20" : "#F0F4F9";
  const pill = dark ? "#004A77" : "#C2E7FF";
  const onPill = dark ? "#C2E7FF" : "#004A77";
  const text = dark ? "#E3E3E3" : "#1F1F1F";
  const muted = dark ? "#9AA0A6" : "#5F6368";
  const border = dark ? "#3C4043" : "#E0E3E7";
  const primary = dark ? "#A8C7FA" : "#0B57D0";
  const slideBg = dark ? "#1D2C44" : "#EAF2FF";
  const slideBg2 = dark ? "#3B2222" : "#FDECEB";
  const sheetRow = dark ? "#2A2C2F" : "#E9EEF6";

  return (
    <svg viewBox="0 0 420 260" fill="none" className="ad-interface-mockup-svg" aria-hidden>
      <rect width="420" height="260" fill={page}/>
      {/* Top GM3 bar */}
      <rect x="0" y="0" width="420" height="36" fill={page}/>
      <rect x="14" y="10" width="16" height="16" rx="4" fill={dark ? "#173C42" : "#D5F1F4"}/>
      <path d="M17.5 15h3.2l1.1 1.4H26a1 1 0 0 1 1 1v4.2a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1V16a1 1 0 0 1 1-1Z" fill="#22A2B2"/>
      <rect x="36" y="14" width="32" height="7" rx="3.5" fill={text} fillOpacity="0.84"/>
      {/* Search pill */}
      <rect x="96" y="6" width="214" height="24" rx="12" fill={search}/>
      <circle cx="110" cy="18" r="4" stroke={muted} strokeWidth="1.4"/>
      <line x1="113" y1="21" x2="115.5" y2="23.5" stroke={muted} strokeWidth="1.4" strokeLinecap="round"/>
      <rect x="122" y="15.5" width="76" height="5" rx="2.5" fill={muted} fillOpacity="0.48"/>
      {/* Top-right AI star, bell, 9-dot waffle, circular avatar */}
      <path d="M342 13l1.3 3.2 3.2 1.3-3.2 1.3-1.3 3.2-1.3-3.2-3.2-1.3 3.2-1.3Z" fill="#4C8DF6"/>
      <circle cx="360" cy="18" r="4.5" stroke={muted} strokeWidth="1.3"/>
      <g fill={muted}>
        <circle cx="375" cy="14.5" r="1.2"/><circle cx="379" cy="14.5" r="1.2"/><circle cx="383" cy="14.5" r="1.2"/>
        <circle cx="375" cy="18" r="1.2"/><circle cx="379" cy="18" r="1.2"/><circle cx="383" cy="18" r="1.2"/>
        <circle cx="375" cy="21.5" r="1.2"/><circle cx="379" cy="21.5" r="1.2"/><circle cx="383" cy="21.5" r="1.2"/>
      </g>
      <circle cx="400" cy="18" r="8.5" fill="#E66B36"/>
      <circle cx="400" cy="15.8" r="2.7" fill="#3B241A"/>
      <path d="M394.5 23.6a5.8 5.8 0 0 1 11 0" fill="#234B6E"/>
      {/* Left sidebar with Material + New FAB & pill nav */}
      <rect x="12" y="42" width="60" height="24" rx="12" fill={surface} stroke={border} strokeWidth="1"/>
      <rect x="21" y="52.6" width="5.5" height="2.6" fill="#FD8B3F"/>
      <rect x="26.5" y="55.2" width="2.6" height="5.5" fill="#02B6CA"/>
      <rect x="26.5" y="52.6" width="5.5" height="2.6" fill="#5C99FF"/>
      <rect x="26.5" y="47.1" width="2.6" height="5.5" fill="#B37AF6"/>
      <rect x="38" y="51" width="24" height="5.5" rx="2.7" fill={text} fillOpacity="0.82"/>
      <rect x="12" y="76" width="74" height="17" rx="8.5" fill={pill}/>
      <rect x="22" y="82" width="34" height="5" rx="2.5" fill={onPill}/>
      <rect x="22" y="102" width="48" height="4.5" rx="2.2" fill={muted} fillOpacity="0.6"/>
      <rect x="22" y="116" width="38" height="4.5" rx="2.2" fill={muted} fillOpacity="0.6"/>
      <rect x="22" y="130" width="52" height="4.5" rx="2.2" fill={muted} fillOpacity="0.48"/>
      <rect x="22" y="144" width="34" height="4.5" rx="2.2" fill={muted} fillOpacity="0.48"/>
      <rect x="22" y="158" width="40" height="4.5" rx="2.2" fill={muted} fillOpacity="0.48"/>
      <rect x="22" y="178" width="56" height="3" rx="1.5" fill={border}/>
      <rect x="22" y="178" width="24" height="3" rx="1.5" fill={primary}/>
      {/* Rounded Drive panel */}
      <path d="M96 48a12 12 0 0 1 12-12h298a12 12 0 0 1 12 12v212H96V48Z" fill={surface} stroke={border} strokeWidth="1"/>
      <rect x="112" y="50" width="94" height="9" rx="4.5" fill={text} fillOpacity="0.86"/>
      <rect x="358" y="48" width="44" height="14" rx="7" fill={surface} stroke={border} strokeWidth="1"/>
      <rect x="380" y="49" width="21" height="12" rx="6" fill={pill}/>
      <rect x="112" y="72" width="66" height="5.5" rx="2.7" fill={muted} fillOpacity="0.72"/>
      {/* Card 1: Doc */}
      <rect x="112" y="86" width="92" height="98" rx="8" fill={card}/>
      <rect x="120" y="94" width="8" height="10" rx="2" fill="#2684FC"/>
      <rect x="133" y="96.5" width="48" height="5" rx="2.5" fill={text} fillOpacity="0.82"/>
      <rect x="118" y="110" width="80" height="52" rx="4" fill="#FFFFFF"/>
      <rect x="125" y="118" width="38" height="4.5" rx="2" fill="#1F1F1F" fillOpacity="0.85"/>
      <rect x="125" y="127" width="64" height="3" rx="1.5" fill="#5F6368" fillOpacity="0.45"/>
      <rect x="125" y="133" width="56" height="3" rx="1.5" fill="#5F6368" fillOpacity="0.35"/>
      <rect x="125" y="139" width="60" height="3" rx="1.5" fill="#5F6368" fillOpacity="0.35"/>
      <circle cx="124" cy="173" r="5" fill="#E66B36"/>
      <rect x="133" y="171" width="52" height="4" rx="2" fill={muted} fillOpacity="0.55"/>
      {/* Card 2: Sheet */}
      <rect x="212" y="86" width="92" height="98" rx="8" fill={card}/>
      <rect x="220" y="94" width="8" height="10" rx="2" fill="#188038"/>
      <rect x="233" y="96.5" width="54" height="5" rx="2.5" fill={text} fillOpacity="0.82"/>
      <rect x="218" y="110" width="80" height="52" rx="4" fill="#FFFFFF"/>
      <rect x="224" y="116" width="68" height="6" rx="1.5" fill="#188038"/>
      <rect x="224" y="125" width="68" height="4" fill={sheetRow}/>
      <rect x="224" y="132" width="68" height="4" fill="#F8FAFD"/>
      <rect x="224" y="139" width="68" height="4" fill={sheetRow}/>
      <rect x="224" y="146" width="68" height="4" fill="#F8FAFD"/>
      <circle cx="224" cy="173" r="5" fill="#E66B36"/>
      <rect x="233" y="171" width="48" height="4" rx="2" fill={muted} fillOpacity="0.55"/>
      {/* Card 3: Slide */}
      <rect x="312" y="86" width="92" height="98" rx="8" fill={card}/>
      <rect x="320" y="94" width="8" height="10" rx="2" fill="#E3A008"/>
      <rect x="333" y="96.5" width="50" height="5" rx="2.5" fill={text} fillOpacity="0.82"/>
      <rect x="318" y="110" width="80" height="52" rx="4" fill={slideBg}/>
      <rect x="326" y="126" width="54" height="6" rx="3" fill={primary} fillOpacity="0.86"/>
      <rect x="326" y="136" width="40" height="3.5" rx="1.7" fill={primary} fillOpacity="0.45"/>
      <circle cx="324" cy="173" r="5" fill="#E66B36"/>
      <rect x="333" y="171" width="46" height="4" rx="2" fill={muted} fillOpacity="0.55"/>
      {/* Lower row */}
      <rect x="112" y="194" width="92" height="56" rx="8" fill={card}/>
      <rect x="118" y="216" width="80" height="34" rx="4" fill="#FFFFFF"/>
      <rect x="212" y="194" width="92" height="56" rx="8" fill={card}/>
      <rect x="218" y="216" width="80" height="34" rx="4" fill="#FFFFFF"/>
      <rect x="312" y="194" width="92" height="56" rx="8" fill={card}/>
      <rect x="318" y="216" width="80" height="34" rx="4" fill={slideBg2}/>
    </svg>
  );
}

function SlackMiniature({ paletteId, dark }: { paletteId: string; dark: boolean }) {
  const family = SLACK_PALETTES[paletteId] ?? SLACK_PALETTES.blue;
  const c = dark ? family.dark : family.light;
  const searchFill = paletteId === "slate" && !dark ? "#DFE2E6" : "#FFFFFF";
  const searchOpacity = paletteId === "slate" && !dark ? 0.9 : 0.18;
  const tileOpacity = paletteId === "slate" && !dark ? 0.08 : 0.14;

  return (
    <svg viewBox="0 0 420 260" fill="none" className="ad-interface-mockup-svg" aria-hidden>
      <rect width="420" height="260" fill={c.chrome}/>
      {/* Top 26px bar */}
      <rect x="122" y="6" width="176" height="15" rx="4.5" fill={searchFill} fillOpacity={searchOpacity}/>
      <circle cx="132" cy="13.5" r="3" stroke={c.onChrome} strokeOpacity="0.8" strokeWidth="1.2"/>
      <rect x="140" y="11.5" width="56" height="4" rx="2" fill={c.onChrome} fillOpacity="0.58"/>
      <path d="M366 9.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1Z" fill="#5BA6FA"/>
      <circle cx="381" cy="13.5" r="3.4" stroke={c.onChrome} strokeOpacity="0.8" strokeWidth="1.2"/>
      <path d="M394 10l4 1.4v3c0 2-1.6 3.3-4 4-2.4-.7-4-2-4-4v-3l4-1.4Z" stroke={c.onChrome} strokeOpacity="0.85" strokeWidth="1.2"/>
      <circle cx="407" cy="13.5" r="3.4" stroke={c.onChrome} strokeOpacity="0.8" strokeWidth="1.2"/>
      {/* Left monochrome rail */}
      <rect x="7" y="30" width="20" height="20" rx="5" fill={c.onChrome} fillOpacity={tileOpacity * 1.4}/>
      <path d="M12.5 36.5l2 7 2.5-5 2.5 5 2-7" stroke={c.onChrome} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      <rect x="8" y="58" width="18" height="16" rx="4.5" fill={c.onChrome} fillOpacity={tileOpacity}/>
      <rect x="8" y="80" width="18" height="16" rx="4.5" fill={c.selected}/>
      <rect x="12" y="85" width="10" height="6" rx="1.5" fill={c.onSelected}/>
      <rect x="8" y="102" width="18" height="16" rx="4.5" fill={c.onChrome} fillOpacity={tileOpacity}/>
      <rect x="8" y="124" width="18" height="16" rx="4.5" fill={c.onChrome} fillOpacity={tileOpacity}/>
      <rect x="8" y="146" width="18" height="16" rx="4.5" fill={c.onChrome} fillOpacity={tileOpacity}/>
      <line x1="7" y1="204" x2="27" y2="204" stroke={c.onChrome} strokeOpacity="0.16"/>
      <rect x="10" y="212" width="14" height="12" rx="3.5" fill={c.onChrome} fillOpacity={tileOpacity}/>
      <circle cx="13.8" cy="218" r="1.1" fill={c.onChrome} fillOpacity="0.85"/>
      <circle cx="17" cy="218" r="1.1" fill={c.onChrome} fillOpacity="0.85"/>
      <circle cx="20.2" cy="218" r="1.1" fill={c.onChrome} fillOpacity="0.85"/>
      <rect x="9" y="230" width="16" height="16" rx="4.5" fill="#E66B36"/>
      {/* Flush tinted sidebar */}
      <path d="M36 33a6 6 0 0 1 6-6h78v227H42a6 6 0 0 1-6-6V33Z" fill={c.sidebar}/>
      <rect x="46" y="36" width="34" height="6.5" rx="3" fill={c.onSidebar} fillOpacity="0.92"/>
      {/* Compact + / compose icon right beside sidebar title */}
      <rect x="100" y="32" width="14" height="14" rx="3.5" fill={c.onSidebar} fillOpacity="0.14"/>
      <path d="M107 36v6M104 39h6" stroke={c.onSidebar} strokeWidth="1.3" strokeLinecap="round"/>
      <line x1="36" y1="53" x2="120" y2="53" stroke={c.onSidebar} strokeOpacity="0.14"/>
      <rect x="44" y="61" width="68" height="13" rx="4.5" fill={c.selected}/>
      <rect x="52" y="65.5" width="38" height="4" rx="2" fill={c.onSelected}/>
      <rect x="48" y="82" width="44" height="4" rx="2" fill={c.onSidebar} fillOpacity="0.62"/>
      <rect x="48" y="94" width="38" height="4" rx="2" fill={c.onSidebar} fillOpacity="0.5"/>
      <rect x="44" y="112" width="30" height="3.5" rx="1.7" fill={c.onSidebar} fillOpacity="0.4"/>
      <circle cx="51" cy="126" r="4" fill="#34D399"/>
      <rect x="59" y="124" width="32" height="4" rx="2" fill={c.onSidebar} fillOpacity="0.74"/>
      <rect x="44" y="142" width="34" height="3.5" rx="1.7" fill={c.onSidebar} fillOpacity="0.4"/>
      <rect x="48" y="153" width="52" height="4.5" rx="2.2" fill={c.onSidebar} fillOpacity="0.78"/>
      <rect x="48" y="165" width="48" height="4.5" rx="2.2" fill={c.onSidebar} fillOpacity="0.58"/>
      {/* Crisp rounded Chat content sheet */}
      <path d="M120 27h208a6 6 0 0 1 6 6v215a6 6 0 0 1-6 6H120V27Z" fill={c.sheet}/>
      <line x1="120" y1="53" x2="334" y2="53" stroke={c.border}/>
      <rect x="132" y="36" width="76" height="7" rx="3.5" fill={c.text}/>
      {/* Flat messages */}
      <rect x="132" y="66" width="18" height="18" rx="4.5" fill="#E66B36"/>
      <rect x="157" y="67" width="48" height="5.5" rx="2.5" fill={c.text}/>
      <rect x="210" y="68" width="24" height="4" rx="2" fill={c.muted} fillOpacity="0.6"/>
      <rect x="157" y="77" width="154" height="4.5" rx="2" fill={c.muted} fillOpacity="0.68"/>
      <rect x="157" y="86" width="128" height="4.5" rx="2" fill={c.muted} fillOpacity="0.45"/>
      <rect x="132" y="106" width="18" height="18" rx="4.5" fill="#007A5A"/>
      <rect x="157" y="107" width="42" height="5.5" rx="2.5" fill={c.text}/>
      <rect x="204" y="108" width="24" height="4" rx="2" fill={c.muted} fillOpacity="0.6"/>
      <rect x="157" y="117" width="142" height="4.5" rx="2" fill={c.muted} fillOpacity="0.68"/>
      <rect x="157" y="126" width="112" height="4.5" rx="2" fill={c.muted} fillOpacity="0.45"/>
      {/* Shared file preview chip */}
      <rect x="157" y="140" width="150" height="36" rx="6" fill={c.cardBg} stroke={c.border}/>
      <rect x="166" y="149" width="16" height="18" rx="3.5" fill={c.accentSoft}/>
      <rect x="188" y="151" width="76" height="5" rx="2.5" fill={c.text} fillOpacity="0.82"/>
      <rect x="188" y="160" width="54" height="4" rx="2" fill={c.muted} fillOpacity="0.55"/>
      {/* Composer */}
      <rect x="132" y="212" width="190" height="30" rx="7" fill={c.composerBg} stroke={c.border}/>
      <circle cx="145" cy="227" r="6" fill={dark ? "#0D4736" : "#D6F2E8"}/>
      <path d="M145 224v6M142 227h6" stroke={dark ? "#5FD1A7" : "#007A5A"} strokeWidth="1.3" strokeLinecap="round"/>
      <rect x="157" y="224.5" width="84" height="5" rx="2.5" fill={c.muted} fillOpacity="0.45"/>
      {/* 4px gapped independent Copilot aside card */}
      <rect x="338" y="27" width="76" height="227" rx="6" fill={c.aside}/>
      <line x1="338" y1="53" x2="414" y2="53" stroke={c.border}/>
      <path d="M350 36l1.1 2.7 2.7 1.1-2.7 1.1-1.1 2.7-1.1-2.7-2.7-1.1 2.7-1.1Z" fill="#4C8DF6"/>
      <rect x="359" y="37" width="32" height="5.5" rx="2.5" fill={c.text}/>
      <rect x="346" y="64" width="60" height="42" rx="6" fill={c.accentSoft}/>
      <rect x="352" y="72" width="44" height="4.5" rx="2" fill={c.accent} fillOpacity="0.88"/>
      <rect x="352" y="81" width="48" height="3.5" rx="1.7" fill={c.accent} fillOpacity="0.5"/>
      <rect x="352" y="89" width="38" height="3.5" rx="1.7" fill={c.accent} fillOpacity="0.5"/>
      <rect x="346" y="116" width="56" height="4" rx="2" fill={c.muted} fillOpacity="0.5"/>
      <rect x="346" y="125" width="48" height="4" rx="2" fill={c.muted} fillOpacity="0.38"/>
      <rect x="346" y="218" width="60" height="22" rx="5" fill={c.composerBg} stroke={c.border}/>
    </svg>
  );
}

/**
 * High-fidelity miniature preview of an installed interface pack, reacting live to Light/Dark preview mode and the
 * chosen Slack color palette. Shared between Admin › Account › Interface and the first-run Setup layout step.
 */
export function InterfacePackPreview({
  packId,
  packName,
  paletteId,
  dark,
  fallbackUrl,
}: {
  packId: string;
  packName: string;
  paletteId: string;
  dark: boolean;
  fallbackUrl?: string;
}) {
  if (packId === "google") return <GoogleMiniature dark={dark}/>;
  if (packId === "slack") return <SlackMiniature paletteId={paletteId} dark={dark}/>;
  if (fallbackUrl) return <img src={fallbackUrl} alt=""/>;
  return <span className="ad-interface-preview-fallback">{packName}</span>;
}

const HIGHLIGHT_KEYS: Record<string, readonly string[]> = {
  google: [
    "admin.interface.highlight.google.home",
    "admin.interface.highlight.google.launcher",
    "admin.interface.highlight.google.style",
  ],
  slack: [
    "admin.interface.highlight.slack.home",
    "admin.interface.highlight.slack.rail",
    "admin.interface.highlight.slack.palettes",
  ],
};

/** Concise feature tags rendered beneath each pack card so administrators grasp the layout difference at a glance. */
export function InterfacePackHighlights({ packId }: { packId: string }) {
  const t = useT();
  const keys = HIGHLIGHT_KEYS[packId];
  if (!keys?.length) return null;
  return (
    <ul className="ad-interface-tags">
      {keys.map((key) => <li key={key}>{t(key)}</li>)}
    </ul>
  );
}
