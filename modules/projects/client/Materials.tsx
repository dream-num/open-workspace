import { lazy, Suspense, useEffect, useState } from "react";
import { fileKinds } from "@open-workspace/client-core/apps";
import { CatalogThumbnail, coverMargins } from "@open-workspace/client-core/covers";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayNumber } from "@open-workspace/client-core/localization";
import { displayDate, displayDateTime, trashedIds, type WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, filePath, ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { uploadIcon } from "@open-workspace/client-core/uploads";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { FilePlus } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { ProjectRecord, GoalBinding } from "@open-workspace/core/projects";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { projectApi } from "./project-api";
import { canCompareUpload, materialSource, nativePin, type MaterialSource } from "./material-source";

const MaterialPreview = lazy(() => import("./MaterialPreview"));

interface MaterialProps {
  goal: ProjectRecord;
  files: WorkspaceFile[];
  canEdit: boolean;
  reload(): void;
}

function isFile(binding: GoalBinding) {
  return binding.resource.type === FILE_RESOURCE || binding.resource.type === "file";
}

export function Materials({ goal, files, canEdit, reload }: MaterialProps) {
  const t = useT();
  const [picker, setPicker] = useState(false);
  const [file, setFile] = useState<WorkspaceFile>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sources, setSources] = useState<Map<string, MaterialSource | null>>(() => new Map());
  const kinds = fileKinds().filter(kind => kind.editor || kind.View).map(kind => kind.id);
  const active = canEdit && goal.state === "active";
  const materials = goal.bindings.filter(isFile);

  useEffect(() => {
    const listed = new Map(files.map(entry => [entry.id, entry]));
    const trashed = trashedIds(files);
    const ids = new Set(goal.bindings.filter(isFile).map(item => item.resource.id));
    let controller: AbortController;
    // Different pins of the same file share one current revision check. A stale response
    // must never restore access after a newer refresh or a change of project.
    async function refresh(fromCatalog: boolean) {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      setSources(new Map());
      for (const id of ids) {
        if (signal.aborted) return;
        const source = trashed.has(id) ? undefined
          : await materialSource(id, signal, fromCatalog ? listed.get(id) : undefined).catch(() => undefined);
        if (!signal.aborted) setSources(previous => new Map(previous).set(id, source ?? null));
      }
    }
    const onFocus = () => void refresh(false);
    void refresh(true);
    window.addEventListener("focus", onFocus);
    return () => {
      controller.abort();
      window.removeEventListener("focus", onFocus);
    };
  }, [goal.bindings, files]);

  async function remove(item: GoalBinding) {
    setError("");
    setBusy(true);
    try {
      await projectApi.unbindResource(goal.id, item.resource, item.id);
      reload();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return <section className="prj-materials">
    <div className="prj-bar">
      <h2>{t("projects.files")}{materials.length > 0 && <small>{displayNumber(materials.length)}</small>}</h2>
      {active && kinds.length > 0 && <button type="button" className="primary" disabled={busy} onClick={() => setPicker(true)}>
        <FilePlus size={18} aria-hidden/>{t("projects.add")}
      </button>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {materials.length > 0 ? <ul className="prj-list po-files">
      {materials.map(item => <Material key={item.id} item={item} source={sources.get(item.resource.id)}
        busy={busy} remove={active ? () => void remove(item) : undefined}/>)}
    </ul> : <p className="prj-empty">{t("projects.noFiles")}</p>}
    {active && picker && <FilePicker kinds={kinds} acceptsFile={entry => !entry.source} title={t("projects.choose")} action={t("projects.next")}
      onClose={() => setPicker(false)} onPick={result => {
        setPicker(false);
        setFile(result.files[0]);
      }}/>}
    {active && file && <ChooseRevision file={file} close={() => setFile(undefined)} add={async pin => {
      await projectApi.bindResource({
        projectId: goal.id,
        resource: { workspace: goal.workspaceId, type: FILE_RESOURCE, id: file.id },
        bindingRole: "supporting",
        ...pin,
      });
      setFile(undefined);
      setError("");
      reload();
    }}/>}
  </section>;
}

function Material({ item, source, busy, remove }: {
  item: GoalBinding;
  source?: MaterialSource | null;
  busy: boolean;
  remove?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [preview, setPreview] = useState<{ compare: boolean; source?: MaterialSource }>();
  const target = new URLSearchParams(location.hash.split("?")[1]).get("material");
  useEffect(() => {
    if (target !== item.id || !source) return;
    const current = document.getElementById("project-material-" + item.id);
    current?.scrollIntoView({ block: "center" });
    current?.focus({ preventScroll: true });
    if (item.retained && source.file.capabilities?.canExport) setPreview({ compare: false, source });
  }, [target, item.id, Boolean(source)]);
  const revision = nativePin(item);
  const file = source?.file;
  const pinned = Boolean(item.pinnedRevision || revision);
  const native = revision !== undefined ? source?.provider : undefined;
  const same = native ? revision === source?.current
    : source && !source.provider && !revision && item.pinnedRevision === String(source.current);
  const href = native && revision !== undefined ? native.href(item.resource.id, revision)
    : file && (!pinned || same) ? filePath(file) : undefined;
  const canCompare = source && !same && (native?.Comparison || (item.retained && canCompareUpload(source.file)));
  const open = () => setPreview({ compare: false, source: source ?? undefined });
  const added = displayDate(item.addedAt, locale, { month: "short", day: "numeric", year: "numeric" });

  const detail = revision && file ? t("projects.linked", { revision: String(revision), date: added }) : t("projects.added", { date: added });
  const Upload = file?.kind === "upload" ? uploadIcon(file) : undefined;
  const glyph = <span className="file-cover-icon">
    {Upload ? <Upload size={40} aria-hidden/> : <ProductIcon kind={file?.kind ?? "upload"} size={40}/>}
  </span>;
  return <li className="prj-row" id={"project-material-" + item.id} tabIndex={-1}>
    <div className="po-file-title">
      {Upload ? <Upload size={18} aria-hidden/> : <ProductIcon kind={file?.kind ?? "upload"} size={18}/>}
      <strong title={file?.name}><UserText>{file?.name ?? t("projects.file")}</UserText></strong>
    </div>
    <div className="po-cover" data-padded={file && coverMargins(file)}>
      {file && (!pinned || same) ? <CatalogThumbnail file={file}>{glyph}</CatalogThumbnail> : glyph}
    </div>
    <small title={displayDateTime(item.addedAt, locale)}>{detail}</small>
    <div className="prj-actions">
      {source === undefined ? <LoadingBar label={t("projects.loading")}/> : <>
        {href ? <a className="po-view" href={href} target="_blank" rel="noopener" onClick={event => {
          // Keep the native deep link available in a new tab. The retained copy also
          // works when the editor has already aged this revision out of its history.
          if (!native || !item.retained || !file?.capabilities?.canExport || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          open();
        }}>{t(!pinned || same ? "projects.view" : "projects.pinned")}</a>
          : item.retained ? <button type="button" className="text-button po-view" onClick={open}>{t("projects.pinned")}</button>
          : <span>{t("projects.unavailable")}</span>}
        {file && pinned && !same && <a href={filePath(file)} target="_blank" rel="noopener">{t("projects.latest")}</a>}
        {source && canCompare && <button type="button" className="text-button" onClick={() => setPreview({ compare: true, source })}>
          {t("projects.compare")}
        </button>}
      </>}
      {remove && <button type="button" className="text-button po-unlink" disabled={busy} onClick={remove}>{t("projects.unlink")}</button>}
    </div>
    {preview && <Suspense fallback={<LoadingBar placement="dialog" label={t("projects.loading")}/>}>
      <MaterialPreview item={item} {...preview} onClose={() => setPreview(undefined)}/>
    </Suspense>}
  </li>;
}

function ChooseRevision({ file, close, add }: {
  file: WorkspaceFile;
  close(): void;
  add(pin: Pick<GoalBinding, "pinnedRevision" | "pinnedNativeRevision">): Promise<void>;
}) {
  const t = useT();
  const locale = useLocale();
  const [source, setSource] = useState<MaterialSource>();
  const [history, setHistory] = useState<number[]>([]);
  const [revision, setRevision] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const result = await materialSource(file.id, signal);
      if (signal.aborted) return;
      if (!result || result.file.kind !== file.kind) {
        setError(t("projects.unavailable"));
        return;
      }
      setSource(result);
      setRevision(result.current);
      if (!result.provider) return;
      const older = await result.provider.history(file.id, signal).catch(() => []);
      if (!signal.aborted) setHistory(older.filter(value => value < result.current));
    }
    void load().catch(() => { if (!signal.aborted) setError(t("projects.unavailable")); });
    return () => controller.abort();
  }, [file.id, file.kind, t]);

  return <Dialog title={t("projects.add")} className="prj-dialog" onClose={() => { if (!busy) close(); }}>
    <p><UserText>{source?.file.name ?? file.name}</UserText></p>
    {source?.provider ? <label>{t("projects.version")}
      <SelectControl value={revision} disabled={busy} onChange={event => setRevision(Number(event.target.value))}>
        <option value={source.current}>{t("projects.current", { revision: String(source.current) })}</option>
        {history.map(value => <option key={value} value={value}>{t("projects.older", { revision: String(value) })}</option>)}
      </SelectControl>
    </label> : source ? <p>{t("projects.saved", { date: displayDateTime(source.current, locale) })}</p>
      : !error && <LoadingBar label={t("projects.loading")}/>}
    <p className="prj-muted">{t("projects.accessNote")}</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" className="text-button" disabled={busy} onClick={close}>{t("workspace.cancel")}</button>
      <button type="button" className="primary" disabled={busy || !source || !revision} onClick={() => {
        if (!source || !revision) return;
        setBusy(true);
        const pin = source.provider ? { pinnedRevision: "collab:" + revision, pinnedNativeRevision: revision }
          : { pinnedRevision: String(revision) };
        void add(pin).catch(reason => {
          setError(errorText(reason));
          setBusy(false);
        });
      }}>{t("projects.link")}</button>
    </div>
  </Dialog>;
}
