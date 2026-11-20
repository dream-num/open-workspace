import { ArrowLeft, Download, EllipsisVertical, Pencil, Star, Trash2, StarFilled } from "../../../platform/client-core/src/ui/icons";
import { lazy, Suspense, useEffect, useState } from "react";
import { useT } from "../../../platform/client-core/src/i18n";
import { appOfKind, type FileViewProps } from "../../../platform/client-core/src/apps";
import { formatBytes, type Kind } from "../../../platform/client-core/src/model";
import { serverStatus } from "../../../platform/client-core/src/server";
import { download, errorText, FileDialog, filePath, format, Popover, ProductIcon } from "../../../platform/client-core/src/shell";
import { createFromUpload, readContent, updateFile } from "../../../platform/client-core/src/storage";
import { editorsFor, uploadIcon, viewerFor } from "../../../platform/client-core/src/uploads";
import "./drive.css";

// The Markdown renderer is the largest part of the viewer; it loads when a Markdown file opens.
// If it cannot be loaded the file is still readable as the text it is.
const Markdown = lazy(() => import("./Markdown").catch(() => ({ default: ({ source }: { source: string }) => <pre>{source}</pre> })));
// Text beyond this is left to the download: a preview does not need to hold a whole log in the page.
const TEXT_LIMIT = 2 * 1024 * 1024;

/** What the app that opens a kind of file is called. */
const productName = (kind: Kind) => appOfKind(kind)?.name ?? "";

/**
 * The viewer for a file Drive keeps as it was uploaded: pictures, video, audio, PDF, Markdown and text are shown,
 * anything else offers a download. Office and PDF files can be opened with an editor, which converts a copy.
 */
export default function Preview({ file, files, back }: FileViewProps) {
  const t = useT();
  const [blob, setBlob] = useState<Blob>();
  const [url, setUrl] = useState<string>();
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  const [renaming, setRenaming] = useState(false);
  const viewer = viewerFor(file);
  const editors = editorsFor(file);
  const Icon = uploadIcon(file);

  useEffect(() => {
    let live = true;
    let objectUrl: string | undefined;
    void Promise.all([readContent(file.id), updateFile(file.id, { openedAt: Date.now() })]).then(async ([stored]) => {
      if (!live) return;
      if (!(stored instanceof Blob)) throw new Error("The uploaded file is unavailable.");
      setBlob(stored);
      if (viewer === "markdown" || viewer === "text") {
        const content = await stored.slice(0, TEXT_LIMIT).text();
        if (live) setText(content);
      } else if (viewer !== "none") {
        // A PDF is given its type explicitly: the browser's viewer needs it, and uploads often arrive without one.
        objectUrl = URL.createObjectURL(viewer === "pdf" ? stored.slice(0, stored.size, "application/pdf") : stored);
        setUrl(objectUrl);
      }
    }).catch((error: unknown) => { if (live) setError(errorText(error)); });
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file.id, viewer]);

  async function openWith(kind: Kind) {
    setError("");
    try {
      // The conversion runs on the workspace server; without it the new file could never open.
      if (!(await serverStatus(true))?.ok) throw new Error(t("Start the workspace server (pnpm serve) to use this"));
      window.location.hash = filePath(await createFromUpload(file.id, kind));
    } catch (error) {
      setError(errorText(error));
    }
  }
  const act = (operation: () => Promise<unknown>) => { setError(""); void operation().catch((error: unknown) => setError(errorText(error))); };

  return <main className="dv">
    <header className="dv-bar">
      <a className="dv-button" href={back} aria-label={t("Close")} title={t("Close")}><ArrowLeft size={22}/></a>
      <Icon size={22} className="dv-kind" aria-hidden/>
      <h1 title={file.name}>{file.name}</h1>
      {editors.length > 0 && <div className="dv-open">
        <button type="button" onClick={() => void openWith(editors[0])}>
          <ProductIcon kind={editors[0]} size={20}/>{format(t, "Open with {0}", productName(editors[0]), true)}
        </button>
        {editors.slice(1).map((kind) => <button type="button" key={kind} onClick={() => void openWith(kind)}>
          <ProductIcon kind={kind} size={20}/>{t(productName(kind))}
        </button>)}
      </div>}
      <span className="dv-space"/>
      <button type="button" className="dv-button" aria-label={t("Download")} title={t("Download")} disabled={!blob}
        onClick={() => { if (blob) download(blob, file.name); }}><Download size={21}/></button>
      <Popover className="dv-menu" label={t("More actions")} icon={<EllipsisVertical size={21}/>}>
        <button type="button" onClick={() => setRenaming(true)}><Pencil size={16}/> {t("Rename")}</button>
        <button type="button" onClick={() => act(() => updateFile(file.id, { starred: !file.starred }))}>
          {file.starred ? <StarFilled size={16}/> : <Star size={16}/>} {t(file.starred ? "Remove star" : "Add star")}</button>
        <button type="button" className="destructive" onClick={() => act(async () => {
          await updateFile(file.id, { trashedAt: Date.now() });
          window.location.hash = back;
        })}><Trash2 size={16}/> {t("Move to Trash")}</button>
      </Popover>
    </header>
    {error && <p className="error dv-error" role="alert">{error}</p>}
    <div className={`dv-stage dv-${viewer}`}>
      {viewer === "image" && url && <img src={url} alt={file.name}/>}
      {viewer === "video" && url && <video src={url} controls/>}
      {viewer === "audio" && url && <div className="dv-card"><Icon size={56} strokeWidth={1.2}/><audio src={url} controls/></div>}
      {viewer === "pdf" && url && <iframe src={url} title={file.name}/>}
      {viewer === "markdown" && text !== undefined && <article className="dv-paper dv-prose">
        <Suspense fallback={null}><Markdown source={text}/></Suspense></article>}
      {viewer === "text" && text !== undefined && <article className="dv-paper"><pre>{text}</pre>
        {(blob?.size ?? 0) > TEXT_LIMIT && <p className="dv-note">{t("The preview shows the beginning of this file. Download it to see the rest.")}</p>}</article>}
      {viewer === "none" && <div className="dv-card">
        <Icon size={56} strokeWidth={1.2}/>
        <strong>{t("No preview available")}</strong>
        <span>{formatBytes(file.size ?? 0)}</span>
        <div>
          {editors[0] && <button type="button" className="primary" onClick={() => void openWith(editors[0])}>
            {format(t, "Open with {0}", productName(editors[0]), true)}</button>}
          <button type="button" className="secondary" disabled={!blob} onClick={() => { if (blob) download(blob, file.name); }}>
            <Download size={16}/> {t("Download")}</button>
        </div>
      </div>}
    </div>
    {renaming && <FileDialog action={{ type: "name", file }} files={files} onClose={() => setRenaming(false)}
      onSubmit={async (value) => { await updateFile(file.id, { name: value }); }}/>}
  </main>;
}
