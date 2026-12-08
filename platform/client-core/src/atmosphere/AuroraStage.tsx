import "./atmosphere.css";

export interface AuroraStageProps {
  /** Awakens the ambient light fields once an AI model answers (SET-027). */
  alive?: boolean;
  /** Ambient prominence of the radial light fields. */
  intensity?: "subtle" | "standard" | "vivid";
  /** Draws the subtle architectural hairline grid and coordinate dots. */
  grid?: boolean;
  className?: string;
}

/**
 * Full-viewport ambient atmospheric canvas: luminous alabaster prism wash in light mode, low-saturation cosmic
 * aurora over obsidian in dark mode, with a precision architectural hairline grid. Moves strictly on transform
 * and opacity and goes completely still under `prefers-reduced-motion: reduce`.
 */
export function AuroraStage({ alive = false, intensity = "standard", grid = true, className }: AuroraStageProps) {
  const classes = [
    "atmo-aurora",
    intensity === "subtle" ? "atmo-aurora-subtle" : intensity === "vivid" ? "atmo-aurora-vivid" : "",
    alive ? "atmo-aurora-alive" : "",
    className ?? "",
  ].filter(Boolean).join(" ");

  return <div className={classes} aria-hidden="true">
    {grid && <div className="atmo-aurora-grid"/>}
    <div className="atmo-aurora-field atmo-aurora-field-a"/>
    <div className="atmo-aurora-field atmo-aurora-field-b"/>
    <div className="atmo-aurora-field atmo-aurora-field-c"/>
  </div>;
}
