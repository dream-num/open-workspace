import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import type { RecordingView } from "@open-workspace/core/call-artifacts";

const playback = (id: string, name: string, download = false) =>
  `/workspace-api/recording/recordings/${encodeURIComponent(id)}/objects/${encodeURIComponent(name)}${download ? "?download=1" : ""}`;

export interface RecordingPosition { object: string; seconds: number; sequence: number }

/** The joined file of each source, or its surviving segments. A passage can also point at one exact original segment. */
export function RecordingPlayer({ recording, position }: { recording: RecordingView; position?: RecordingPosition }) {
  const t = useT();
  const [selected, setSelected] = useState<string>();
  const names = new Set(recording.tracks.flatMap(track => track.object && !track.segments.some(part => part.object === track.object) ? [track.object] : track.segments.flatMap(part => part.object ?? [])));
  const choices = recording.objects.filter(object => names.has(object.name) || !object.track || !names.size || object.name === position?.object);
  const object = choices.find(item => item.name === (selected ?? position?.object)) ?? choices[0];
  if (!object || (recording.state !== "ready" && recording.state !== "partial")) return null;
  const labels = { microphone: "meet.devices.microphone", camera: "meet.devices.camera", screen: "meet.recording.screen", "screen-audio": "meet.recording.screenAudio" } as const;
  function label(name: string) {
    const track = recording.tracks.find(item => item.object === name || item.segments.some(part => part.object === name));
    if (!track) return name;
    const source = t(labels[track.source]);
    const caption = t("meet.recording.source", { name: track.user.name, source });
    const repeated = recording.tracks.filter(item => item.user.id === track.user.id && item.source === track.source);
    const title = repeated.length > 1 ? t("meet.recording.take", { source: caption, number: repeated.indexOf(track) + 1 }) : caption;
    const part = track.segments.find(segment => segment.object === name && name !== track.object);
    return part ? t("meet.recording.segment", { source: title, number: part.index + 1 }) : title;
  }
  const player = {
    className: "mr-player", controls: true, preload: position && !selected ? "metadata" : "none", src: playback(recording.id, object.name),
    "aria-label": t("meet.recording.play"),
    onLoadedMetadata: (event: { currentTarget: HTMLMediaElement }) => {
      if (selected || position?.object !== object.name) return;
      event.currentTarget.currentTime = position.seconds;
      void event.currentTarget.play().catch(() => {});
    },
  };
  return <>
    {choices.length > 1 && <label className="mr-source">{t("meet.recording.sourceLabel")}
      <select value={object.name} onChange={event => setSelected(event.target.value)}>{choices.map(item =>
        <option key={item.name} value={item.name}>{label(item.name)}</option>)}</select></label>}
    {object.mediaType.startsWith("video/") ? <video key={object.name} {...player}/> : <audio key={object.name} {...player}/>}
    {recording.you.export && <a className="mr-action" href={playback(recording.id, object.name, true)} download>{t("meet.recordingFile.download")}</a>}
  </>;
}
