import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { readUpload } from "@open-workspace/client-core/storage";
import { describeSurface, surfaceGeneration, watchSurface } from "@open-workspace/client-core/surface";
import { openDocument } from "@open-workspace/copilot-contracts";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { capability } from "./availability";
import type { OpenDoc } from "./DocDraft";

/*
 * Spoken document audio (BP19; GEN-007; docs/ui/copilot.md): queues a worker task to read the open document aloud
 * section by section into an audio file kept beside it in Drive, plays it in the panel, and flags when the document
 * moves past the revision the audio reads.
 */

interface SpokenSection { index: number; heading: string; characters: number }
interface SpokenView {
  id: string;
  file: { id: string; name: string; mediaType?: string };
  sourceRevision: number;
  outOfDate: boolean;
  mediaType: string;
  sections: SpokenSection[];
}
interface SpokenGetAnswer {
  source: { id: string; name: string; kind: string; currentRevision: number; protected?: boolean };
  spoken: SpokenView | null;
}
interface SpokenTaskOutput {
  id: string;
  file: { id: string; name: string; mediaType?: string };
  source: { id: string; name: string; kind: string; revision: number };
  mediaType: string;
  bytes: number;
  sections: SpokenSection[];
  outOfDate: boolean;
}
interface TaskView {
  id: string;
  state: string;
  output?: SpokenTaskOutput;
  error?: { code?: string; message?: string };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function liveDocRevision(doc: OpenDoc): number | undefined {
  const open = openDocument(describeSurface());
  return open && open.id === doc.id && open.workspace === doc.workspace ? open.revision : undefined;
}

export function SpokenDoc({ doc, onClose }: { doc: OpenDoc; onClose(): void }) {
  const t = useT();
  const generation = useSyncExternalStore(watchSurface, surfaceGeneration);
  const [liveRevision, setLiveRevision] = useState<number | undefined>(() => liveDocRevision(doc));
  const [spoken, setSpoken] = useState<SpokenView | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string>();
  const [error, setError] = useState<string>();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Track the open document's live saved revision so edits immediately mark earlier audio out of date.
  useEffect(() => {
    const sync = () => {
      const rev = liveDocRevision(doc);
      if (rev !== undefined) setLiveRevision(rev);
    };
    sync();
    const timer = window.setInterval(sync, 1000);
    return () => window.clearInterval(timer);
  }, [doc, generation]);

  // Load any previously generated spoken audio for this document.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(undefined);
    void callCapability<SpokenGetAnswer>(capability("office.doc.spoken.get"), { id: doc.id })
      .then((answer) => {
        if (!active) return;
        setSpoken(answer.spoken);
        setLiveRevision((current) => current ?? answer.source.currentRevision);
      }, (failure) => {
        if (active) setError(message(failure));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [doc.id]);

  // Fetch the uploaded audio bytes whenever the spoken audio file changes.
  useEffect(() => {
    let active = true;
    let objectUrl: string | undefined;
    setAudioUrl(undefined);
    if (!spoken?.file.id) return;
    void readUpload(spoken.file.id).then((blob) => {
      if (!active || !blob) return;
      const typed = blob.type ? blob : blob.slice(0, blob.size, spoken.mediaType);
      objectUrl = URL.createObjectURL(typed);
      setAudioUrl(objectUrl);
    }, (failure) => {
      if (active) setError(message(failure));
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [spoken?.file.id, spoken?.mediaType]);

  async function generate() {
    setGenerating(true);
    setError(undefined);
    try {
      const queued = await callCapability<{ id: string }>(capability("office.doc.speak"), { id: doc.id });
      const deadline = Date.now() + 120_000;
      for (;;) {
        if (!mounted.current) return;
        const task = await callCapability<TaskView>(capability("workspace.task.get"), { id: queued.id });
        if (!mounted.current) return;
        if (task.state === "done" && task.output) {
          const out = task.output;
          setSpoken({
            id: out.id,
            file: out.file,
            sourceRevision: out.source.revision,
            outOfDate: false,
            mediaType: out.mediaType,
            sections: out.sections,
          });
          setLiveRevision((current) => current === undefined ? out.source.revision : Math.max(current, out.source.revision));
          break;
        }
        if (task.state === "failed") {
          setError(task.error?.message || t("copilot.spokenDoc.failed"));
          break;
        }
        if (task.state === "cancelled") {
          setError(t("copilot.spokenDoc.cancelled"));
          break;
        }
        if (Date.now() > deadline) {
          setError(t("copilot.spokenDoc.timeout"));
          break;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 200));
      }
    } catch (failure) {
      if (mounted.current) setError(message(failure));
    } finally {
      if (mounted.current) setGenerating(false);
    }
  }

  const outOfDate = Boolean(spoken && (spoken.outOfDate || (liveRevision !== undefined && liveRevision !== spoken.sourceRevision)));

  return <section className="cp-plan" aria-label={t("copilot.spokenDoc.title")}>
    <h2 className="cp-plan-title">{t("copilot.spokenDoc.title")}</h2>
    <p className="cp-plan-note">{t("copilot.spokenDoc.intro")}</p>
    {loading && <LoadingBar label={t("copilot.loading")}/>}
    {spoken && <article className="cp-spoken-card" aria-label={t("copilot.spokenDoc.audioCard")}>
      <div className="cp-spoken-head">
        <a className="cp-link" href={`#/file/${encodeURIComponent(spoken.file.id)}`}>{spoken.file.name}</a>
        <p className="cp-plan-note">{t("copilot.spokenDoc.meta", { revision: spoken.sourceRevision, count: spoken.sections.length })}</p>
      </div>
      {outOfDate && <p role="status" className="cp-spoken-stale">{t("copilot.spokenDoc.outOfDate", { revision: spoken.sourceRevision })}</p>}
      {audioUrl && <audio className="cp-spoken-player" controls src={audioUrl} aria-label={t("copilot.spokenDoc.player")}/>}
      {spoken.sections.length > 0 && <ol className="cp-spoken-sections">
        {spoken.sections.map((section) => <li key={section.index}>
          <span>{section.heading || t("copilot.spokenDoc.untitledSection", { index: section.index })}</span>
        </li>)}
      </ol>}
    </article>}
    {generating && <p role="status">{t("copilot.spokenDoc.generating")}</p>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip cp-plan-approve" disabled={generating || loading} onClick={() => void generate()}>
        {t(spoken ? "copilot.spokenDoc.update" : "copilot.spokenDoc.create")}
      </button>
      <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
    </div>
  </section>;
}
