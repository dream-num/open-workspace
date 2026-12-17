import { useEffect, useRef, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import type { ParticipantView } from "@open-workspace/core/call";
import { MiniCall, type MiniCallProps } from "./MiniCall";

/*
 * The call in picture-in-picture (MC2, RTC-064), following Google Meet's: Back to tab at the top, the people and what
 * is presented in a column, the latest caption when captions are on, and the call's controls below. It is drawn by the
 * room into the floating window with a portal, so every control is the room's own; closing the window never leaves
 * the call. In-call chat is not offered here.
 */

export interface FloatingTile {
  key: string;
  name: string;
  user?: ParticipantView["user"];
  /** A camera or a shared screen; without one the tile shows the person's avatar. */
  track?: MediaStreamTrack;
  mirror?: boolean;
  speaking?: boolean;
  presenting?: boolean;
}

function TileVideo({ track, mirror }: { track: MediaStreamTrack; mirror?: boolean }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    element.srcObject = new MediaStream([track]);
    void element.play().catch(() => {});
    return () => { element.srcObject = null; };
  }, [track]);
  return <video ref={video} className={mirror ? "mirror" : undefined} muted playsInline autoPlay/>;
}

export function FloatingCall({ agent, micHint, title, tiles, caption, onBack, controls }: {
  agent?: ReactNode;
  micHint?: ReactNode;
  title: string;
  tiles: FloatingTile[];
  /** The latest caption, with who said it, while captions are on. */
  caption?: { name: string; text: string };
  onBack(): void;
  controls: Omit<MiniCallProps, "title" | "back" | "floating">;
}) {
  const t = useT();
  return <div className="mc-float" data-testid="floating-call">
    <header className="mc-float-head">
      <span className="mc-float-title" title={title}>{title}</span>
      {agent}
      <button type="button" className="mc-float-back" onClick={onBack}>{t("meet.float.back")}</button>
    </header>
    {micHint}
    <div className="mc-float-stage">
      {tiles.map((tile) => <figure key={tile.key} className={`mc-float-tile${tile.speaking ? " speaking" : ""}${tile.presenting ? " presenting" : ""}`} data-participant={tile.name}>
        {tile.track ? <TileVideo track={tile.track} mirror={tile.mirror}/> : <Avatar user={tile.user ?? { name: tile.name }} size={48} className="mc-float-initial"/>}
        <figcaption>{tile.presenting ? t("meet.float.presenting", { name: tile.name }) : tile.name}</figcaption>
      </figure>)}
    </div>
    {caption && <p className="mc-float-caption" role="status"><strong>{caption.name}</strong> {caption.text}</p>}
    <MiniCall title={title} floating {...controls}/>
  </div>;
}
