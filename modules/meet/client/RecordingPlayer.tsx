import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { RecordingView } from "@open-workspace/core/call-artifacts";
import { meetingTime, recordingTimeLabel, type ReplayClocks } from "./recording-timeline";

const playback = (id: string, name: string, download = false) =>
  `/workspace-api/recording/recordings/${encodeURIComponent(id)}/objects/${encodeURIComponent(name)}${download ? "?download=1" : ""}`;

export interface RecordingPosition { object: string; seconds?: number; autoplay?: boolean }

/** The joined file of each source, or its surviving segments. A passage can also point at one exact original segment. */
export function RecordingPlayer({ recording, clocks, position, onSelect, onMedia, preload = "none" }: {
  recording: RecordingView; clocks: ReplayClocks;
  position?: RecordingPosition;
  onSelect(object: string): void;
  onMedia?(element: HTMLMediaElement | null): void;
  preload?: "metadata" | "none";
}) {
  const t = useT(), locale = useLocale();
  const [at, setAt] = useState<{ object: string; second: number }>();
  const media = useRef<HTMLMediaElement | null>(null);
  const attach = useCallback((element: HTMLMediaElement | null) => { media.current = element; onMedia?.(element); }, [onMedia]);
  const names = new Set(recording.tracks.flatMap(track => track.object && !track.segments.some(part => part.object === track.object) ? [track.object] : track.segments.flatMap(part => part.object ?? [])));
  const choices = recording.objects.filter(object => names.has(object.name) || !object.track || !names.size || object.name === position?.object);
  const object = choices.find(item => item.name === position?.object) ?? choices[0];
  useEffect(() => {
    const element = media.current, seconds = position?.seconds;
    if (!element || position?.object !== object?.name || seconds === undefined) return;
    const seek = () => {
      element.currentTime = seconds;
      if (position?.autoplay !== false) void element.play().catch(() => {});
    };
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
  function showClock(event: SyntheticEvent<HTMLMediaElement>) {
    const name = event.currentTarget.dataset.object;
    const ms = name && meetingTime(clocks.get(name), event.currentTarget.currentTime);
    if (!name || typeof ms !== "number") { setAt(undefined); return; }
    const second = Math.floor(ms / 1000);
    setAt(current => current?.object === name && current.second === second ? current : { object: name, second });
  }
  const player = {
    ref: attach, className: "mr-player", controls: true, preload, src: playback(recording.id, object.name), "data-object": object.name,
    "data-anchor-seconds": position?.seconds !== undefined ? String(position.seconds) : undefined,
    "aria-label": t("meet.recording.play"),
    onTimeUpdate: showClock, onSeeking: showClock, onSeeked: showClock, onLoadedMetadata: showClock, onError: () => setAt(undefined),
  };
  return <>
    {choices.length > 1 && <label className="mr-source">{t("meet.recording.sourceLabel")}
      <SelectControl value={object.name} onChange={event => onSelect(event.target.value)}>{choices.map(item =>
        <option key={item.name} value={item.name}>{label(item.name)}</option>)}</SelectControl></label>}
    {object.mediaType.startsWith("video/") ? <video key={object.name} {...player}/> : <audio key={object.name} {...player}/>}
    {at?.object === object.name && <div className="mr-meeting-time">{t("meet.recording.meetingTime", { time: recordingTimeLabel(locale, at.second) })}</div>}
    {recording.you.export && <a className="mr-action" href={playback(recording.id, object.name, true)} download>{t("meet.recordingFile.download")}</a>}
  </>;
}
