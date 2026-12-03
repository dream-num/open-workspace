import { useCallback, useEffect, useRef } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import type { RecordingView } from "@open-workspace/core/call-artifacts";

const playback = (id: string, name: string, download = false) =>
  `/workspace-api/recording/recordings/${encodeURIComponent(id)}/objects/${encodeURIComponent(name)}${download ? "?download=1" : ""}`;

export interface RecordingPosition { object: string; seconds?: number; sequence: number }

/** The joined file of each source, or its surviving segments. A passage can also point at one exact original segment. */
export function RecordingPlayer({ recording, position, onSelect, onMedia, preload = "none" }: {
  recording: RecordingView;
  position?: RecordingPosition;
  onSelect(object: string): void;
  onMedia?(element: HTMLMediaElement | null): void;
  preload?: "metadata" | "none";
}) {
  const t = useT();
  const media = useRef<HTMLMediaElement | null>(null);
  const attach = useCallback((element: HTMLMediaElement | null) => { media.current = element; onMedia?.(element); }, [onMedia]);
  const names = new Set(recording.tracks.flatMap(track => track.object && !track.segments.some(part => part.object === track.object) ? [track.object] : track.segments.flatMap(part => part.object ?? [])));
  const choices = recording.objects.filter(object => names.has(object.name) || !object.track || !names.size || object.name === position?.object);
  const object = choices.find(item => item.name === position?.object) ?? choices[0];
  useEffect(() => {
    const element = media.current, seconds = position?.seconds;
    if (!element || position?.object !== object?.name || seconds === undefined) return;
    const seek = () => { element.currentTime = seconds; void element.play().catch(() => {}); };
    if (element.readyState >= 1) seek();
    else {
      element.addEventListener("loadedmetadata", seek, { once: true });
      if (element.preload === "none") element.load();
    }
    return () => element.removeEventListener("loadedmetadata", seek);
  }, [position, object?.name]);
  if (!object || (recording.state !== "ready" && recording.state !== "partial")) return null;
  const labels = { microphone: "meet.devices.microphone", camera: "meet.devices.camera", screen: "meet.recording.screen", "screen-audio": "meet.recording.screenAudio" } as const;
  function label(name: string) {
    const track = recording.tracks.find(item => item.object === name || item.segments.some(part => part.object === name));
    if (!track) return name;
    const source = t(labels[track.source]);
    const caption = t("meet.recording.source", { name: track.user.name, source });
    const repeated = recording.tracks.filter(item => item.user.id === track.user.id && item.source === track.source);
    const title = repeated.length > 1 ? t("meet.recording.take", { source: caption, number: repeated.indexOf(track) + 1 }) : caption;
    const part = track.segments.find(segment => segment.object === name);
    return part ? t("meet.recording.segment", { source: title, number: part.index + 1 }) : title;
  }
  const player = {
    ref: attach, className: "mr-player", controls: true, preload, src: playback(recording.id, object.name), "data-object": object.name,
    "aria-label": t("meet.recording.play"),
  };
  return <>
    {choices.length > 1 && <label className="mr-source">{t("meet.recording.sourceLabel")}
      <select value={object.name} onChange={event => onSelect(event.target.value)}>{choices.map(item =>
        <option key={item.name} value={item.name}>{label(item.name)}</option>)}</select></label>}
    {object.mediaType.startsWith("video/") ? <video key={object.name} {...player}/> : <audio key={object.name} {...player}/>}
    {recording.you.export && <a className="mr-action" href={playback(recording.id, object.name, true)} download>{t("meet.recordingFile.download")}</a>}
  </>;
}
