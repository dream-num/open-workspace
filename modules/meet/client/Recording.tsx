import { displayDateTime } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { serverStatus } from "@open-workspace/client-core/server";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { recordingNotesCommand, recordingQualities, type CallRecordingStatus, type RecordingQuality, type RecordingView } from "@open-workspace/core/call-artifacts";

import { RecordingPlayback } from "./RecordingPlayback";

/*
 * Recording in a call, as Google Meet shows it (docs/ui/meet.md, "Recording"; R5; RTC-037, RTC-041): a pill at the
 * top for everyone while a call is recorded, a Recording panel where a host starts and stops it, each behind a
 * dialog, and the meeting's recordings in its details, each playable only by whoever may read it. The recording
 * module's capabilities are reached by their ids; where the module is not installed, none of this is shown.
 */

const recordingStates = new Set(["requested", "starting", "recording"]);
/** How often the call's recording state is read again while in the call, in milliseconds. */
const POLL_MS = 3000;


/** The call's recording state, read now and every few seconds; `undefined` where recording is not installed. */
export function useCallRecording(call: string | undefined) {
  const [status, setStatus] = useState<CallRecordingStatus>();
  const [installed, setInstalled] = useState<boolean>();
  // Whether the server has the recording module at all: without it, nothing of recording is shown or asked.
  useEffect(() => { void serverStatus().then((server) => setInstalled(!!server?.modules && "recording" in server.modules)); }, []);
  const read = useCallback(async () => {
    if (!call || !installed) return;
    try { setStatus(await callCapability<CallRecordingStatus>("recording.call.get", { call })); } catch { /* Read again on the next beat. */ }
  }, [call, installed]);
  useEffect(() => {
    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [read]);
  return { status: installed ? status : undefined, refresh: read };
}

/** What everyone in the call sees while it is recorded, whatever their right on the recording (RTC-037). */
export function RecordingPill({ status }: { status?: CallRecordingStatus }) {
  const t = useT();
  if (!status?.recording || !recordingStates.has(status.recording.state)) return null;
  return <div className="mr-pill" role="status" aria-live="polite"><span className="mr-dot" aria-hidden="true"/>{t("meet.recording.pill")}</div>;
}

export function RecordingPanel({ status, refresh, organizer, requested, onRequest, defaultQuality = "standard", onQualityChange }: {
  status: CallRecordingStatus; refresh(): Promise<void>; organizer: boolean; requested?: string; onRequest(recording: string): void;
  defaultQuality?: RecordingQuality; onQualityChange?(quality: RecordingQuality): void;
}) {
  const t = useT();
  // With Drive, a recording is saved in the organizer's Drive as Google Meet saves one (R5); without it, it stays its starter's.
  const [modules, setModules] = useState<Record<string, unknown>>();
  useEffect(() => { void serverStatus().then(server => setModules(server?.modules)); }, []);
  const drive = modules && "files" in modules;
  const minutes = modules && "minutes" in modules;
  const [includeVideo, setIncludeVideo] = useState(false);
  const [quality, setQuality] = useState<RecordingQuality>(defaultQuality);
  useEffect(() => { setQuality(defaultQuality); }, [defaultQuality]);
  const [asking, setAsking] = useState<"start" | "stop">();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const on = !!status.recording && recordingStates.has(status.recording.state);
  const act = async (what: "start" | "stop") => {
    setBusy(true); setProblem(undefined);
    try { await callCapability(`recording.recording.${what}`, { call: status.call, ...(what === "start" && { mode: includeVideo ? "tracks" : "audio", quality }) }); setAsking(undefined); await refresh(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };
  const requestNotes = async (recording: string) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await callCapability(recordingNotesCommand.id, { call: status.call, recording });
      onRequest(recording);
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  };
  const running = status.recording?.state === "recording" ? status.recording.id : undefined;
  return <div className="mrec">
    <h3 className="mr-title">{t("meet.recording.title")}</h3>
    <p>{t(on && status.recording?.mode === "tracks" ? "meet.recording.videoTracks" : "meet.recording.tracks")}</p>
    {on && status.recording?.quality && <p className="mr-quality-badge" data-testid="recording-active-quality">{t("meet.recording.qualityLabel")}: {t(`meet.recording.quality.${status.recording.quality}`)}</p>}
    <p>{t(drive ? "meet.recording.drive" : "meet.recording.private")}</p>
    <p className="mr-note">{t("meet.recording.encryption")}</p>
    {status.recording?.state === "finalizing" && <p role="status">{t("meet.recording.saving")}</p>}
    {problem && <p role="alert" className="mr-problem">{problem}</p>}
    {on ? <button type="button" className="mr-action" disabled={!status.stop.allowed || busy} title={status.stop.reason} onClick={() => setAsking("stop")}>{t("meet.recording.stop")}</button>
      : <button type="button" className="mr-action" disabled={!status.start.allowed || busy} title={status.start.reason} onClick={() => setAsking("start")}>{t("meet.recording.start")}</button>}
    {organizer && minutes && running && (requested === running
      ? <p role="status">{t("meet.recording.notesRequested")}</p>
      : <><p>{t("meet.recording.notesScope")}</p><button type="button" className="mr-action" disabled={busy} onClick={() => void requestNotes(running)}>{t("meet.recording.requestNotes")}</button></>)}
    {!on && !status.start.allowed && status.start.reason && <p className="mr-note">{status.start.reason}</p>}
    {asking && <div className="mr-dialog" role="dialog" aria-modal="true" aria-label={t(asking === "start" ? "meet.recording.confirmTitle" : "meet.recording.stopTitle")}>
      <h2>{t(asking === "start" ? "meet.recording.confirmTitle" : "meet.recording.stopTitle")}</h2>
      <p>{t(asking === "start" ? "meet.recording.confirmText" : "meet.recording.stopText")}</p>
      {asking === "start" && <label className="mr-source"><input type="checkbox" checked={includeVideo} onChange={event => setIncludeVideo(event.target.checked)}/>{t("meet.recording.includeVideo")}</label>}
      {asking === "start" && <label className="mr-quality">
        <span>{t("meet.recording.qualityLabel")}</span>
        <SelectControl
          data-testid="recording-quality-select"
          aria-label={t("meet.recording.qualityLabel")}
          value={quality}
          onChange={event => {
            const next = event.target.value as RecordingQuality;
            setQuality(next);
            onQualityChange?.(next);
          }}
        >
          {recordingQualities.map(option => <option key={option} value={option}>{t(`meet.recording.quality.${option}`)}</option>)}
        </SelectControl>
      </label>}
      <div className="mr-buttons">
        <button type="button" onClick={() => setAsking(undefined)}>{t("meet.recording.cancel")}</button>
        <button type="button" className="mr-confirm" disabled={busy} onClick={() => void act(asking)}>{t(asking === "start" ? "meet.recording.confirmStart" : "meet.recording.confirmStop")}</button>
      </div>
    </div>}
  </div>;
}

/** The recordings of a meeting, or of one call, that the reader may read: each with its own state, playable here (RTC-014, RTC-041). */
export function MeetingRecordings({ origin, call }: { origin: { type: string; id: string }; call: string }) {
  const t = useT();
  const locale = useLocale();
  const [found, setFound] = useState<RecordingView[]>();
  useEffect(() => {
    let live = true;
    // Every call held from the same origin, so that a meeting shows the recordings of each time it was held.
    void callCapability<{ recordings: RecordingView[] }>("recording.recording.list", { origin: { type: origin.type, id: origin.id } })
      .then((answer) => { if (live) setFound(answer.recordings); }, () => { if (live) setFound(undefined); });
    return () => { live = false; };
  }, [origin.type, origin.id, call]);
  if (!found) return null;
  return <section className="mr-list" aria-label={t("meet.recording.list")}>
    <h3>{t("meet.recording.list")}</h3>
    {!found.length && <p className="mr-note">{t("meet.recording.none")}</p>}
    {found.map((recording) => <article key={recording.id} className="mr-item">
        <p className="mr-when">{displayDateTime(recording.timeline.startedAt, locale)}</p>
        <p className={`mr-state mr-state-${recording.state}`}>{t(`meet.recording.state.${recording.state}`)}{recording.quality ? ` · ${t(`meet.recording.quality.${recording.quality}`)}` : ""}</p>
        {recording.state === "partial" && <p className="mr-note">{t("meet.recording.partial")}</p>}
        <RecordingPlayback key={recording.id + ":" + recording.revision} recording={recording} compact/>
      </article>)}
  </section>;
}
