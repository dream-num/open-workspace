import { lazy, Suspense } from "react";
import type { HairlineStageProps } from "./HairlineStage";
import "./atmosphere.css";

const HairlineStageLazy = lazy(() => import("./HairlineStage"));

/** Static zero-CLS placeholder matching HairlineStage's exact aspect box while its async chunk loads. */
export function HairlineFallback({ compact = false, frameless = false, className }: { compact?: boolean; frameless?: boolean; className?: string }) {
  const classes = [
    "atmo-hairline-fallback",
    compact ? "atmo-hairline-compact" : "",
    frameless ? "atmo-hairline-frameless" : "",
    className ?? "",
  ].filter(Boolean).join(" ");
  return <div className={classes} aria-hidden="true"/>;
}

/** Lazy-loaded isometric HairlineStage with a zero-CLS fallback so heavy scene geometry stays off the first script. */
export function LazyHairlineStage(props: HairlineStageProps) {
  return <Suspense fallback={<HairlineFallback compact={props.compact} frameless={props.frameless} className={props.className}/>}>
    <HairlineStageLazy {...props}/>
  </Suspense>;
}
