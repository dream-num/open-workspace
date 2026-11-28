import { useEffect, useState } from "react";
import { appById, type FileViewProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { ArrowLeft } from "@open-workspace/client-core/ui/icons";
import type { RecordingView } from "@open-workspace/core/call-artifacts";
import { RecordingTranscript } from "./RecordingTranscript";
import "./meet.css";

/*
 * A meeting's recording opened from Drive (R5): the file Google Meet saves in its organizer's Meet Recordings folder.
 * The Drive file holds no bytes; its id is the recording's, so the page asks the recording module, which asks the
 * Drive file who may play and download it. A reader without access is told so and nothing more.
 */

const playback = (id: string, name: string, download = false) =>
  `/workspace-api/recording/recordings/${encodeURIComponent(id)}/objects/${encodeURIComponent(name)}${download ? "?download=1" : ""}`;

export default function RecordingFile({ file, back }: FileViewProps) {
  const t = useT();
  const locale = useLocale();
  const [playAt, setPlayAt] = useState<{ file: string; object: string; seconds: number; sequence: number }>();
  const [found, setFound] = useState<{ recording?: RecordingView; problem?: string }>();
  useEffect(() => {
    let live = true;
    void callCapability<RecordingView>("recording.recording.get", { recording: file.id })
      .then((recording) => { if (live) setFound({ recording }); }, (error: unknown) => { if (live) setFound({ problem: errorText(error) }); });
    return () => { live = false; };
  }, [file.id]);
  const recording = found?.recording?.id === file.id ? found.recording : undefined;
  const target = playAt?.file === file.id ? playAt : undefined;
  const object = recording?.objects.find(item => item.name === target?.object) ?? recording?.objects[0];
  function seek(player: HTMLMediaElement) {
    if (!target) return;
    player.currentTime = target.seconds;
    void player.play().catch(() => {});
  }
  const playable = !!object && (recording?.state === "ready" || recording?.state === "partial");
  return <div className="ph mr-file">
    <ProductBar app={appById("meet")!}/>
    <main className="mr-file-body">
      <div className="mr-file-head">
        <a className="mr-file-back" href={back} aria-label={t("meet.recordingFile.back")} title={t("meet.recordingFile.back")}><ArrowLeft size={20}/></a>
        <h1>{file.name}</h1>
      </div>
      {!found && <p role="status">{t("meet.recordingFile.loading")}</p>}
      {found?.problem && <p role="alert" className="mr-problem">{found.problem}</p>}
      {recording && <>
        <p className="mr-when">{new Date(recording.timeline.startedAt).toLocaleString(locale)}</p>
        <p className={`mr-state mr-state-${recording.state}`}>{t(`meet.recording.state.${recording.state}`)}</p>
        {recording.state === "partial" && <p className="mr-note">{t("meet.recording.partial")}</p>}
        {playable && (object!.mediaType.startsWith("video/")
          ? <video key={target?.sequence} onLoadedMetadata={event => seek(event.currentTarget)} className="mr-player" controls preload="metadata" src={playback(recording.id, object!.name)} aria-label={t("meet.recording.play")}/>
          : <audio key={target?.sequence} onLoadedMetadata={event => seek(event.currentTarget)} className="mr-player" controls preload="metadata" src={playback(recording.id, object!.name)} aria-label={t("meet.recording.play")}/>)}
        {playable && recording.you.export && <a className="mr-action" href={playback(recording.id, object!.name, true)} download>{t("meet.recordingFile.download")}</a>}
        {recording.state === "ready" && <RecordingTranscript key={recording.id + ":" + recording.revision} recording={recording} play={(track, seconds) => {
          const object = recording.objects.find(item => item.track === track);
          if (object) setPlayAt(current => ({ file: file.id, object: object.name, seconds, sequence: (current?.sequence ?? 0) + 1 }));
        }}/>}
      </>}
    </main>
  </div>;
}
