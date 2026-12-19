import { Suspense, useEffect, useState } from "react";
import { kindById } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useOfficePreview } from "@open-workspace/client-core/editor/office-preview";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { CONTENT_KIND, CONTENT_REVISION, routes } from "@open-workspace/client-core/server";
import { UserText } from "@open-workspace/client-core/text";
import { editorsFor, isOfficePreviewable, viewerFor } from "@open-workspace/client-core/uploads";
import type { GoalBinding } from "@open-workspace/core/projects";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { PreviewMedia } from "@open-workspace/client-core/ui/PreviewMedia";
import { nativePin, type MaterialSource } from "./material-source";
import "./material-preview.css";

interface PreviewProps {
  item: GoalBinding;
  source?: MaterialSource;
  compare: boolean;
  onClose(): void;
}

interface Retained {
  fileId: string;
  kind: string;
  name: string;
  revision: string;
  nativeRevision?: number;
  snapshot?: unknown;
  dataBase64?: string;
  mediaType?: string;
}

async function readRetained(item: GoalBinding, source: MaterialSource | undefined, signal: AbortSignal) {
  const result = await callCapability<Retained>("projects.material.read", {
    projectId: item.projectId, bindingId: item.id,
  }, { signal });
  if (result.fileId !== item.resource.id || (source && source.file.kind !== result.kind)) return null;
  if (!result.revision || result.nativeRevision !== nativePin(item)) return null;
  if (item.pinnedRevision && result.revision !== item.pinnedRevision) return null;
  if (result.nativeRevision !== undefined && !result.snapshot) return null;
  return result;
}

export default function MaterialPreview({ item, source, compare, onClose }: PreviewProps) {
  const t = useT();
  const [retained, setRetained] = useState<Retained | null>();
  const revision = nativePin(item);
  const Comparison = source?.provider?.Comparison;
  useEffect(() => {
    if (!item.retained) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readRetained(item, source, signal).catch(() => null).then(result => {
      if (!signal.aborted) setRetained(result);
    });
    return () => controller.abort();
  }, [item, source]);

  if (compare && source && Comparison && revision && (!item.retained || retained)) {
    const leftSnapshot = retained && { fileId: retained.fileId, kind: retained.kind, nativeRevision: revision, snapshot: retained.snapshot };
    return <Suspense fallback={<LoadingBar placement="dialog" label={t("projects.loading")}/>}>
      <Comparison fileId={item.resource.id} kind={source.file.kind} left={revision} right={source.current}
        leftSnapshot={leftSnapshot || undefined} onClose={onClose}/>
    </Suspense>;
  }

  return <Dialog title={t(compare ? "projects.compare" : "projects.pinned")} className="prj-preview" onClose={onClose}>
    {retained === undefined ? <LoadingBar label={t("projects.loading")}/>
      : !retained ? <p role="alert">{t("projects.unavailable")}</p>
      : <div className={compare ? "prj-preview-panes compare" : "prj-preview-panes"}>
        <section>
          <h3>{compare ? t("projects.linkedSide") : <UserText>{retained.name}</UserText>}</h3>
          <div className="prj-preview-body"><RetainedContent data={retained}/></div>
        </section>
        {compare && source && <section>
          <h3>{t("projects.latestSide")}</h3>
          <div className="prj-preview-body"><CurrentUpload source={source}/></div>
        </section>}
      </div>}
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button>
    </div>
  </Dialog>;
}

function RetainedContent({ data }: { data: Retained }) {
  const t = useT();
  const [bytes] = useState(() => {
    if (data.dataBase64 === undefined) return;
    try {
      const raw = Uint8Array.from(atob(data.dataBase64), char => char.charCodeAt(0));
      return new Blob([raw], { type: data.mediaType });
    } catch {
      return;
    }
  });
  if (bytes) return <Upload name={data.name} blob={bytes}/>;
  const kind = kindById(data.kind);
  if (!data.snapshot || !kind?.editor || (!kind.revisions && data.kind !== "pdf")) return <p role="alert">{t("projects.noPreview")}</p>;
  return <Office fileId={data.fileId} name={data.name} kind={data.kind} content={data}/>;
}

function Office({ fileId, name, kind, content }: { fileId: string; name: string; kind: string; content: Retained | Blob }) {
  const t = useT();
  const file: WorkspaceFile = {
    id: fileId, kind, name, parentId: null, createdAt: 0, modifiedAt: 0,
    capabilities: {
      canRead: true, canComment: false, canEdit: false, canCreateChild: false,
      canMove: false, canTrash: false, canDelete: false, canSeeAccess: false,
      canShare: false, canManageAccess: false, canCopy: false, canDuplicate: false,
      canPrint: false, canDownload: false, canExport: false, canReadHistory: false,
    },
  };
  const [input] = useState(() => content instanceof Blob ? content : { snapshot: content.snapshot });
  const { hostRef, state } = useOfficePreview(file, input, kind, t("projects.noPreview"));
  return <>
    <div ref={hostRef} className="prj-preview-office" data-state={state} hidden={state === "error"}/>
    {state === "loading" && <LoadingBar placement="overlay" label={t("projects.loading")}/>}
    {state === "error" && <p role="alert">{t("projects.noPreview")}</p>}
  </>;
}

function CurrentUpload({ source }: { source: MaterialSource }) {
  const t = useT();
  const [blob, setBlob] = useState<Blob | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      const response = await fetch(routes.fileContent(encodeURIComponent(source.file.id)), { signal, cache: "no-store" });
      // The upload may have changed again since the user opened the comparison.
      if (response.status !== 200 || response.headers.get(CONTENT_KIND) !== "bytes"
        || response.headers.get(CONTENT_REVISION) !== String(source.current)) return null;
      return response.blob();
    }
    void read().catch(() => null).then(result => { if (!signal.aborted) setBlob(result); });
    return () => controller.abort();
  }, [source]);
  return blob === undefined ? <LoadingBar placement="overlay" label={t("projects.loading")}/>
    : blob ? <Upload name={source.file.name} blob={blob}/> : <p role="alert">{t("projects.unavailable")}</p>;
}

// The same plain-text preview budget as Drive, Chat and Mail.
const TEXT_LIMIT = 2 * 1024 * 1024;

function Upload({ name, blob }: { name: string; blob: Blob }) {
  const t = useT();
  const info = { name, mediaType: blob.type };
  const viewer = viewerFor(info);
  const office = isOfficePreviewable(info) ? editorsFor(info)[0] : undefined;
  const [content, setContent] = useState<string | null>();
  useEffect(() => {
    if (office) return;
    let active = true;
    let url: string | undefined;
    async function load() {
      if (viewer === "text" || viewer === "markdown") return blob.slice(0, TEXT_LIMIT).text();
      if (viewer === "pdf") {
        // Never navigate an iframe to user-supplied HTML, even if its filename ends in .pdf.
        if (await blob.slice(0, 5).text() !== "%PDF-" || !active) return null;
        return url = URL.createObjectURL(blob.slice(0, blob.size, "application/pdf"));
      }
      if (viewer === "image") return url = URL.createObjectURL(blob);
      return null;
    }
    void load().catch(() => null).then(value => { if (active) setContent(value); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [blob, viewer, office]);
  if (office) return <Office fileId="upload" name={name} kind={office} content={blob}/>;
  if (content === undefined) return <LoadingBar placement="overlay" label={t("projects.loading")}/>;
  if (content === null) return <p role="alert">{t("projects.noPreview")}</p>;
  if (viewer === "image") return <PreviewMedia kind="image" src={content} name={name} onError={() => setContent(null)}/>;
  if (viewer === "pdf") return <PreviewMedia kind="pdf" src={content} name={name}/>;
  return <article>
    <pre dir="auto">{content}</pre>
    {blob.size > TEXT_LIMIT && <p>{t("projects.previewLimited")}</p>}
  </article>;
}
