import { useEffect, useRef, useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { serverStatus } from "@open-workspace/client-core/server";
import { download, errorText, ShareDialog } from "@open-workspace/client-core/shell";
import { MaterialButton } from "@open-workspace/client-core/ui/MaterialButton";
import { fileAsNow } from "@open-workspace/client-core/storage";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { Download, FileText, Users } from "@open-workspace/client-core/ui/icons";
import { finished, type TaskView } from "@open-workspace/core/task";
import type { RecordingView, Transcript } from "@open-workspace/core/call-artifacts";

import { RecordingMinutes } from "./RecordingMinutes";
import { TranscriptPassages } from "./TranscriptPassages";
import { useRecordingResult } from "./recording-result";
import type { ReplayClocks } from "./recording-timeline";

function TranscriptStatus({ id, state }: { id: string; state: Transcript["state"] }) {
  const t = useT();
  const [task, setTask] = useState<Pick<TaskView, "state" | "position" | "runAfter" | "error">>();
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        // Transcription uses the same ID for its artifact and its private workspace task.
        const task = await callCapability<TaskView>("workspace.task.get", { id });
        if (!live) return;
        // A decision wait can be woken early; its expiration is not a speech retry deadline.
        const timedRetry = task.state === "retrying" || task.error?.code === "rate_limited" || task.error?.code === "unavailable";
        setTask({ state: task.state, error: task.error, position: task.position, runAfter: timedRetry ? task.runAfter : undefined });
        if (finished(task.state)) return;
      } catch (error) {
        if (!live) return;
        setTask(undefined);
        if (error instanceof CapabilityRefusal && ["forbidden", "unauthenticated", "not_found", "not_enabled"].includes(error.code)) return;
      }
      timer = setTimeout(() => void read(), 1000);
    }
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [id]);
  const detail = task?.error?.detail;
  if (task?.state === "failed" && detail && typeof detail === "object") {
    if (detail.reason === "historical_microphone_incomplete") return t("meet.transcript.historicalIncomplete");
    if (detail.reason === "historical_microphone_recorder") return t("meet.transcript.historicalRecorder");
  }
  if (task?.state === "queued" && task.position !== undefined) return t("meet.transcript.queuePosition", { count: task.position });
  if ((task?.state === "waiting" || task?.state === "retrying") && task.runAfter !== undefined) {
    return t("meet.transcript.retryTime", { time: task.runAfter });
  }
  return t(`meet.transcript.state.${task?.state === "running" ? "running" : state}`);
}

export function RecordingTranscript({ recording, clocks, media, play, compact }: {
  recording: RecordingView; clocks: ReplayClocks; media: HTMLMediaElement | null; compact?: boolean; play(object: string, seconds: number): void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(!compact);
  const [installed, setInstalled] = useState(false), [loaded, setLoaded] = useState(false);
  const [id, setId] = useState<string>();
  const [revision, setRevision] = useState<number>();
  const { result, problem: readProblem, refresh } = useRecordingResult<Transcript>("transcription.transcript.get", "transcript", id, revision);
  const [problem, setProblem] = useState<string>(), [pending, setPending] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let live = true;
    void serverStatus().then(async status => {
      if (!live || !status?.modules || !("transcription" in status.modules)) return;
      const found = await callCapability<{ transcript?: string }>("transcription.transcript.find", { recording: recording.id, sourceRevision: recording.revision });
      if (live) { setInstalled(true); setId(found.transcript); setLoaded(true); }
    }).catch(() => { /* An unavailable optional module contributes no reader. */ });
    return () => { live = mounted.current = false; };
  }, [recording.id, recording.revision]);
  async function request() {
    setPending(true); setProblem(undefined);
    try {
      const created = await callCapability<{ transcript: string }>("transcription.transcript.create", { recording: recording.id });
      if (mounted.current) setId(created.transcript);
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  const [driveLink, setDriveLink] = useState<{ file: string; name: string }>();
  const [sharingFile, setSharingFile] = useState<WorkspaceFile>();
  const filedId = driveLink?.file ?? result?.driveFile?.file;
  async function shareDocument() {
    if (!filedId) return;
    try {
      const file = await fileAsNow(filedId);
      if (!mounted.current) return;
      if (file) setSharingFile(file);
      else setProblem(t("meet.transcript.fileUnavailable"));
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
  }
  async function fileInDrive() {
    if (!result?.you?.export) return;
    setPending(true); setProblem(undefined);
    try {
      const filed = await callCapability<{ file: string; name: string }>("transcription.transcript.file", {
        transcript: result.id,
        expectedRevision: result.revision,
        shareWithInvitees: false,
      });
      if (mounted.current) {
        setDriveLink({ file: filed.file, name: filed.name });
        refresh();
      }
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  async function exportSubtitles() {
    if (!result?.you?.export) return;
    setPending(true); setProblem(undefined);
    try {
      const file = await callCapability<{ webvtt: string }>("transcription.transcript.export", { transcript: result.id, expectedRevision: result.revision });
      if (mounted.current) download(new Blob([file.webvtt], { type: "text/vtt;charset=utf-8" }), "meeting-transcript.vtt");
    } catch (error) { if (mounted.current) setProblem(errorText(error)); }
    finally { if (mounted.current) setPending(false); }
  }
  if (!installed || !loaded || (!id && !["owner", "manager", "editor"].includes(recording.you.role ?? ""))) return null;
  const trigger = compact && <MaterialButton expanded={expanded} onClick={() => setExpanded(!expanded)}>{t("meet.transcript.title")}</MaterialButton>;
  if (!expanded) return trigger;
  return <>{trigger}<section aria-label={t("meet.transcript.title")} className="mr-transcript">
    <h2>{t("meet.transcript.title")}</h2>
    {!id && <>
      {recording.transcription === "queue_full" && recording.you.role === "owner" && <p role="status">{t("meet.transcript.queueFull")}</p>}
      <p>{t("meet.transcript.destination")}</p>
      <MaterialButton variant="filled-tonal" disabled={pending} onClick={() => void request()}>{t("meet.transcript.generate")}</MaterialButton>
    </>}
    {(problem || readProblem) && <p role="alert">{problem || readProblem}</p>}
    {result && <>
      <p role="status">{["queued", "running", "failed", "partial"].includes(result.state)
        ? <TranscriptStatus key={result.id} id={result.id} state={result.state}/>
        : t(`meet.transcript.state.${result.state}`)}</p>
      {result.state === "ready" && result.originalRevision !== undefined && result.latestRevision !== undefined && <>
        <p>{result.revision === result.originalRevision ? t("meet.transcript.original") : t("meet.transcript.version", { revision: result.revision })}
          {result.edited && <> · {t("meet.transcript.editedBy")} <PersonName id={result.edited.by}/></>}</p>
        {result.revision < result.latestRevision && <p role="status">{t("meet.transcript.older")}</p>}
        {result.revision > result.originalRevision && <MaterialButton disabled={pending} onClick={() => setRevision(result.revision - 1)}>{t("meet.transcript.previous")}</MaterialButton>}
        {result.revision < result.latestRevision && <MaterialButton disabled={pending} onClick={() => setRevision(result.revision + 1 === result.latestRevision ? undefined : result.revision + 1)}>{t("meet.transcript.next")}</MaterialButton>}
      </>}
      {result.segments.length > 0 && <TranscriptPassages key={result.id + ":" + result.revision} transcript={result} clocks={clocks} media={media} play={play} refresh={refresh} callId={recording.callId}/>}
      {result.state === "ready" && (result.driveFile || driveLink) && (
        <p className="mr-transcript-drive">
          <a data-testid="transcript-drive-link" href={`#/file/${(driveLink ?? result.driveFile)!.file}`} target="_blank" rel="noopener noreferrer">
            {t("meet.transcript.openInDrive", { name: (driveLink ?? result.driveFile)!.name })}
          </a>
        </p>
      )}
      {result.state === "ready" && result.you?.export && (
        <div className="mr-transcript-actions">
          <MaterialButton data-testid="transcript-file-drive" variant="filled-tonal" icon={FileText} disabled={pending} onClick={() => void fileInDrive()}>
            {t(result.driveFile || driveLink ? "meet.transcript.updateDrive" : "meet.transcript.saveToDrive")}
          </MaterialButton>
          {filedId && <MaterialButton variant="outlined" icon={Users} onClick={() => void shareDocument()}>{t("meet.transcript.shareDocument")}</MaterialButton>}
          <MaterialButton variant="outlined" icon={Download} disabled={pending} onClick={() => void exportSubtitles()}>{t("meet.transcript.download")}</MaterialButton>
        </div>
      )}
      {result.state === "ready" && result.you?.export && <p className="mr-note">{t("meet.transcript.saveAudience")}</p>}
      {sharingFile && <ShareDialog initialRole="viewer" file={sharingFile} files={[sharingFile]} onClose={() => setSharingFile(undefined)}/>}
      {result.state === "ready" && !result.segments.length && <p>{t("meet.transcript.silence")}</p>}
    </>}
  </section>
    {result?.state === "ready" && <RecordingMinutes key={result.id + ":" + result.revision} transcript={result} recording={recording} clocks={clocks} play={play}/>}
  </>;
}
