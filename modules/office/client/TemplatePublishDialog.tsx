import { useRef, useState, type FormEvent } from "react";
import { ORG_TEMPLATE_KINDS, type LibraryManagement, type OrgTemplateKind, type OrgTemplateSummary } from "@open-workspace/core/document-management";
import { describe, kindById } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { FileUp, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { acceptedFiles, importTemplate } from "./template-import";
import { useDestinations } from "./TemplateTypes";

interface Upload {
  files: File[];
  title: string;
  state: "pending" | "working" | "done" | "failed";
  error?: string;
}

interface Props {
  library: LibraryManagement;
  initialType: string;
  editing?: OrgTemplateSummary;
  onSaved: (updated: boolean) => Promise<void>;
  onClose: (partial: boolean) => void;
}

const fileTitle = (file: File) => file.name.replace(/(?:\.univer)?\.[^.]+$/i, "").slice(0, 120);

export function TemplatePublishDialog({ library, initialType, editing, onSaved, onClose }: Props) {
  const t = useT();
  const locale = useLocale();
  const destinations = useDestinations(library);
  const types = library.types.filter(type => !type.archived || type.id === editing?.typeId);
  const selected = types.find(type => type.id === initialType) ?? (!library.organization ? types[0] : undefined);
  const [typeId, setTypeId] = useState(editing ? editing.typeId ?? "" : selected?.id ?? "");
  const [kind, setKind] = useState<OrgTemplateKind>(editing?.kind ?? selected?.kind ?? "doc");
  const chosen = types.find(type => type.id === typeId);
  const target = chosen?.departmentId ? `department/${chosen.departmentId}` : chosen?.scope;
  const audience = destinations.find(place => place.id === target);
  const [title, setTitle] = useState(editing?.title ?? "");
  const [category, setCategory] = useState(editing?.category ?? "General");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [source, setSource] = useState("");
  const [content, setContent] = useState("");
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [rights, setRights] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hasPublished = useRef(false);
  const importer = useRef<HTMLDivElement>(null);
  const batch = uploads.length > 1;
  const partial = uploads.some(entry => entry.state === "done");
  const required = !editing && !uploads.length && !source.trim() &&
    (["base", "board", "pdf"].includes(kind) || kind === "site" && !content.trim());
  const incomplete = batch ? uploads.some(entry => !entry.title.trim()) : !title.trim();

  function close() {
    if (!busy) onClose(hasPublished.current);
  }

  function clear() {
    setRights(false);
    setUploads([]);
    setSource("");
    setContent("");
    setError("");
  }

  function select(files: File[]) {
    if (!files.length) return;
    clear();
    // Supporting assets and pages alongside index.html belong to a single site.
    const site = kind === "site";
    const bundle = site && (editing || files.some(file => file.name === "index.html" || !/\.html$/i.test(file.name)));
    const groups = bundle ? [files] : files.map(file => [file]);
    setUploads(groups.map(group => ({ files: group, title: fileTitle(group[0]), state: "pending" })));
    if (groups.length === 1 && !editing && !title.trim()) setTitle(fileTitle(files[0]));
  }

  function patch(index: number, change: Partial<Upload>) {
    setUploads(list => list.map((item, i) => index === i ? { ...item, ...change } : item));
  }

  async function publish(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    const common = {
      ...(!typeId ? { category: category.trim() || "General" } : !editing ? { typeId } : {}),
      description: description.trim(),
    };
    const send = async (name: string, data: object) => {
      const payload = { ...common, title: name.trim(), ...data };
      if (editing) await callCapability("office.template.org.update", { ...payload, id: editing.id, expectedVersion: editing.version });
      else await callCapability("office.template.org.publish", { ...payload, kind });
    };
    try {
      if (uploads.length) {
        // One converter at a time. A failed file must not discard or republish its successful siblings.
        let failed = false;
        for (const [index, upload] of uploads.entries()) {
          if (upload.state === "done") continue;
          patch(index, { state: "working", error: undefined });
          const data = await importTemplate(importer.current!, kind, upload.files, locale).catch(() => undefined);
          if (!data) {
            failed = true;
            patch(index, { state: "failed", error: t("office.admin.library.importFail") });
            continue;
          }
          try {
            await send(batch ? upload.title : title, data);
            hasPublished.current = true;
            patch(index, { state: "done" });
          } catch (err) {
            failed = true;
            patch(index, { state: "failed", error: t(errorText(err)) });
          }
        }
        if (failed) return;
      } else {
        const data: Record<string, unknown> = {};
        if (source.trim()) data.sourceFileId = source.trim();
        else if (!editing) {
          const body = content.trim();
          if (body) {
            if (kind === "doc" || kind === "smartdoc") data.text = body;
            else if (kind === "site") data.files = [{ path: "index.html", content: body }];
            else if (kind === "sheet") data.rows = body.split(/\r?\n/).map(line => line.split(",").map(cell => cell.trim()));
            else if (kind === "slide") data.slides = [{ layout: "title_and_body", title: title.trim(), body }];
          }
        }
        await send(title, data);
      }
      await onSaved(!!editing);
    } catch (err) { setError(t(errorText(err))); }
    finally { setBusy(false); }
  }

  return <Modal className="odm-publish" labelledBy="odm-editor-heading" onClose={close}>
    <div className="odm-list-head">
      <h2 id="odm-editor-heading">{t(editing ? "office.admin.library.editTitle" : "office.admin.library.add")}</h2>
      <button type="button" className="odm-icon" disabled={busy} onClick={close} aria-label={t("workspace.close")}><X size={20}/></button>
    </div>
    <div className="odm-importer" aria-hidden inert ref={importer}/>
    <form onSubmit={publish}>
      <fieldset className="odm-fields" disabled={busy}>
        <div className="odm-pair">
          <label className="odm-row">{t("office.admin.library.type")}
            <SelectControl className="ad-input" value={typeId} disabled={!!editing || partial} onChange={event => {
              const id = event.target.value;
              setTypeId(id);
              setKind(types.find(type => type.id === id)?.kind ?? kind);
              clear();
            }}>
              {library.organization && <option value="">{t("office.admin.library.named")}</option>}
              {types.map(type => {
                const target = type.departmentId ? `department/${type.departmentId}` : type.scope;
                return <option value={type.id} key={type.id}>{type.name} · {describe(type.kind, locale).label} · {destinations.find(place => place.id === target)?.name}</option>;
              })}
            </SelectControl>
          </label>
          <label className="odm-row">{t("office.admin.docMgmt.templateKind")}
            <SelectControl className="ad-input" value={kind} disabled={!!editing || !!typeId || partial}
              onChange={event => { setKind(event.target.value as OrgTemplateKind); clear(); }}>
              {ORG_TEMPLATE_KINDS.filter(kindById).map(editor => <option key={editor} value={editor}>{describe(editor, locale).label}</option>)}
            </SelectControl>
          </label>
        </div>
        {audience && <span className="odm-muted">{t("office.admin.library.audience")} · <UserText>{audience.name}</UserText></span>}
        {!uploads.length ? <label className="odm-drop">
          <FileUp size={24}/>
          <strong>{t(editing ? "office.admin.library.replace" : "office.admin.library.upload")}</strong>
          <span className="odm-muted">{acceptedFiles(kind).replaceAll(",", "  ")}</span>
          <input type="file" disabled={!!source.trim() || !!content.trim()} accept={acceptedFiles(kind)} multiple={!editing || kind === "site"}
            aria-label={t(editing ? "office.admin.library.replace" : "office.admin.library.upload")}
            onChange={event => { select(Array.from(event.target.files ?? [])); event.target.value = ""; }}/>
        </label> : <div>
          <div className="odm-list-head">
            <strong>{t("office.admin.library.selectedCount", { count: uploads.length })}</strong>
            <button type="button" className="odm-text-action" onClick={clear}>{t("office.admin.library.clear")}</button>
          </div>
          <div className="odm-batch" aria-live="polite">
            {uploads.map((item, index) => <div key={index} className="odm-queue-item">
              <div>
                {batch && <input className="ad-input" value={item.title} maxLength={120} required disabled={item.state === "done"}
                  aria-label={t("office.admin.library.fileTitle", { name: item.files[0].name })} onChange={e => patch(index, { title: e.target.value })}/>}
                <span className="odm-muted"><UserText>{item.files.map(file => file.name).join(", ")}</UserText></span>
              </div>
              <span>{t(`office.admin.library.queue.${item.state}`)}</span>
              {item.error && <span className="ad-error" role="alert">{item.error}</span>}
            </div>)}
          </div>
        </div>}
        <span className="odm-muted">{t(kind === "site" ? "office.admin.library.siteHelp" : "office.admin.library.fileHelp")}</span>
        {!batch && <label className="odm-row">{t("office.admin.docMgmt.templateTitle")}
          <input maxLength={120} className="ad-input" required value={title} onChange={e => setTitle(e.target.value)} placeholder={t("office.admin.docMgmt.templateTitlePlaceholder")}/>
        </label>}
        {!typeId && library.organization && <label className="odm-row">{t("office.admin.docMgmt.templateCategory")}
          <input className="ad-input" value={category} onChange={e => setCategory(e.target.value)}/>
        </label>}
        <label className="odm-row">{t("office.admin.docMgmt.templateDescription")}
          <input className="ad-input" value={description} onChange={e => setDescription(e.target.value)}/>
        </label>
        {editing && <span className="odm-muted">{t("office.admin.library.scopeHint")}</span>}
        {!uploads.length && <>
          <label className="odm-row">{t("office.admin.docMgmt.templateSourceFile")}
            <input className="ad-input" disabled={!!content.trim()} value={source}
              onChange={e => { setSource(e.target.value); setRights(false); }} placeholder={t("office.admin.docMgmt.templateSourcePlaceholder")}/>
          </label>
          {!editing && !source && !["base", "board", "pdf"].includes(kind) && <label className="odm-row">{t("office.admin.docMgmt.templateContent")}
            <textarea className="ad-input odm-textarea" value={content} onChange={e => setContent(e.target.value)} placeholder={t("office.admin.docMgmt.templateContentPlaceholder")}/>
          </label>}
        </>}
        {(uploads.length > 0 || source.trim() || typeId && !editing) && <label className="odm-inline">
          <input type="checkbox" checked={rights} required onChange={e => setRights(e.target.checked)}/>
          <span>{t("office.admin.library.rights")}</span>
        </label>}
        {error && <p role="alert" className="ad-error">{error}</p>}
      </fieldset>
      <div className="dialog-actions">
        <button type="button" disabled={busy} className="ad-button" onClick={close}>{t("office.admin.library.cancel")}</button>
        <button className="ad-button primary" type="submit" disabled={busy || incomplete || required || !typeId && !library.organization}>
          {busy ? t("office.admin.library.working") : editing ? t("office.admin.library.save")
            : partial ? t("office.admin.library.retry") : batch ? t("office.admin.library.publishBatch", { count: uploads.length }) : t("office.admin.docMgmt.publishTemplate")}
        </button>
      </div>
    </form>
  </Modal>;
}
