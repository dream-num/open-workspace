import { useState } from "react";
import {
  ORG_TEMPLATE_KINDS, type HiddenStarter, type LibraryManagement, type OrgTemplateKind, type OrgTemplateSummary, type TemplateCover,
} from "@open-workspace/core/document-management";
import { describe, kindById, templateText } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { TemplatePicture } from "@open-workspace/client-core/covers";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Miniature } from "@open-workspace/client-core/Miniature";
import { nameFilter } from "@open-workspace/client-core/names";
import { errorText, Modal, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { Archive, ChevronLeft, ChevronRight, EllipsisVertical, Eye, Pencil, RotateCcw, Search, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { useDestinations } from "./TemplateTypes";

interface Entry {
  kind: OrgTemplateKind;
  id: string;
  title: string;
  detail: string;
  audience: string;
  removed: boolean;
  retired?: boolean;
  shared?: OrgTemplateSummary;
}

interface Props {
  library: LibraryManagement;
  templates: OrgTemplateSummary[];
  hidden: HiddenStarter[];
  edit: (template: OrgTemplateSummary) => void;
  refresh: () => Promise<void>;
  onNotice: (text: string) => void;
}

const pageSize = 12;

function Picture({ item, large = false }: { item: Entry; large?: boolean }) {
  const t = useT();
  const [state, setState] = useState<TemplateCover["state"]>();
  return <span className={large ? "odm-large" : "odm-cover"}>
    <span className="odm-picture" data-frame={kindById(item.kind)?.frame ?? "page"}>
      {item.shared
        ? <TemplatePicture template={item.shared} manage onState={setState}/>
        : <Miniature kind={item.kind} templateId={item.id}/>}
    </span>
    {item.shared && state && state !== "ready" && <span className="odm-render" data-state={state}
      title={t(`office.admin.library.cover.${state}`)}>{t(`office.admin.library.cover.${state}`)}</span>}
  </span>;
}

export function TemplateLibraryList({ library, templates, hidden, edit, refresh, onNotice }: Props) {
  const t = useT();
  const locale = useLocale();
  const destinations = useDestinations(library);
  const [target, setTarget] = useState("");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [source, setSource] = useState("");
  const [page, setPage] = useState(0);
  const [dialog, setDialog] = useState<{ item: Entry; preview?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editors = ORG_TEMPLATE_KINDS.filter(kindById);
  const selected = destinations.find(item => item.id === target) ?? destinations[0];
  const departmentId = selected?.id.startsWith("department/") ? selected.id.slice("department/".length) : undefined;
  const scope = departmentId ? "department" : selected?.id;
  const removed = new Set(hidden.filter(row => row.scope === scope && row.departmentId === departmentId).map(row => row.kind + ":" + row.id));
  const retired = new Set(library.types.filter(type => type.archived).map(type => type.id));
  const shared: Entry[] = templates.map(template => ({
    id: template.id, kind: template.kind, title: template.title, detail: template.category, shared: template,
    removed: template.status === "archived", retired: !!template.typeId && retired.has(template.typeId),
    audience: template.departmentName ?? t(`office.admin.library.${template.scope ?? "organization"}`),
  }));
  const builtins: Entry[] = editors.flatMap(editor => (kindById(editor)?.templates ?? []).map(entry => ({
    id: entry.id, kind: editor, title: templateText(editor, entry, "name", locale), detail: templateText(editor, entry, "subtitle", locale),
    removed: removed.has(editor + ":" + entry.id), audience: t("office.admin.library.builtin"),
  })));
  const matches = nameFilter(query, locale);
  const filtered = [...shared, ...builtins].filter(entry => {
    if (kind && entry.kind !== kind) return false;
    if (source === "shared" && !entry.shared || source === "builtin" && entry.shared || source === "removed" && !entry.removed && !entry.retired) return false;
    return matches([entry.title, entry.detail, entry.audience, entry.shared?.description].join(" "));
  });
  const last = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const current = Math.min(last, page);
  const start = current * pageSize;
  const shown = filtered.slice(start, start + pageSize);

  function close() {
    setDialog(undefined);
    setError("");
  }

  async function update(item: Entry, permanent = false) {
    setBusy(true);
    setError("");
    onNotice("");
    try {
      const { shared } = item;
      if (shared) {
        const identity = { id: shared.id, expectedVersion: shared.version };
        if (permanent) await callCapability("office.template.org.delete", identity);
        else await callCapability("office.template.org.update", { ...identity, status: item.removed ? "published" : "archived" });
        onNotice(t(permanent ? "office.admin.docMgmt.templateDeleted" : "office.admin.docMgmt.templateUpdated"));
      } else {
        await callCapability("office.template.builtin.visibility", {
          kind: item.kind, id: item.id, hidden: !item.removed, scope, ...(departmentId ? { departmentId } : {}),
        });
        onNotice(t(item.removed ? "office.admin.library.restored" : "office.admin.library.removed", { name: item.title }));
      }
      close();
      await refresh();
    } catch (err) { setError(t(errorText(err))); }
    finally { setBusy(false); }
  }

  return <section className="odm-section" aria-labelledby="odm-templates-heading">
    <div className="odm-list-head">
      <h2 id="odm-templates-heading">{t("office.admin.docMgmt.templatesTitle")}</h2>
      <label className="odm-inline">{t("office.admin.library.manageFor")}
        <SelectControl className="ad-input" value={selected?.id ?? ""} onChange={event => { setTarget(event.target.value); setPage(0); }}>
          {destinations.map(place => <option key={place.id} value={place.id}>{place.name}</option>)}
        </SelectControl>
      </label>
    </div>
    {!library.organization && !library.types.some(type => !type.archived) && <p className="ad-message">{t("office.admin.library.empty")}</p>}
    {error && !dialog && <p className="ad-error" role="alert">{error}</p>}
    <div className="odm-catalog">
      <div className="odm-tools">
        <label className="odm-search"><Search size={20}/>
          <input type="search" aria-label={t("office.admin.library.search")} placeholder={t("office.admin.library.search")}
            value={query} onChange={event => { setQuery(event.target.value); setPage(0); }}/>
        </label>
        <SelectControl className="ad-input" value={kind} aria-label={t("office.admin.library.products")}
          onChange={event => { setKind(event.target.value); setPage(0); }}>
          <option value="">{t("office.admin.library.products")}</option>
          {editors.map(editor => <option key={editor} value={editor}>{describe(editor, locale).label}</option>)}
        </SelectControl>
        <SelectControl className="ad-input" aria-label={t("office.admin.library.sources")} value={source}
          onChange={event => { setSource(event.target.value); setPage(0); }}>
          <option value="">{t("office.admin.library.sources")}</option>
          <option value="builtin">{t("office.admin.library.builtin")}</option>
          <option value="shared">{t("office.admin.library.shared")}</option>
          <option value="removed">{t("office.admin.library.inactive")}</option>
        </SelectControl>
      </div>
      <table className="ad-table odm-list" aria-label={t("office.admin.docMgmt.templatesTitle")}>
        <thead><tr>
          <th>{t("office.admin.docMgmt.templateTitle")}</th>
          <th>{t("office.admin.library.product")}</th>
          <th>{t("office.admin.library.origin")}</th>
          <th>{t("office.admin.docMgmt.templateStatus")}</th>
          <th>{t("office.admin.docMgmt.templateActions")}</th>
        </tr></thead>
        <tbody>
          {shown.map(item => {
            const { shared } = item;
            const status = item.retired && !item.removed ? t("office.admin.library.typeRetired")
              : shared ? t(`office.admin.docMgmt.status.${shared.status}`)
              : t(item.removed ? "office.admin.library.hidden" : "office.admin.library.active");
            return <tr key={item.kind + ":" + item.id + ":" + (shared?.version ?? 0)}>
              <td><button type="button" className="odm-title" onClick={() => setDialog({ item, preview: true })}>
                <Picture item={item}/>
                <span><strong><UserText>{item.title}</UserText></strong>
                  <small><UserText>{item.detail}</UserText></small>
                  {shared && <small className="odm-audience"><UserText>{item.audience}</UserText></small>}</span>
              </button></td>
              <td><span className="odm-product"><ProductIcon kind={item.kind} size={18}/>{describe(item.kind, locale).label}</span></td>
              <td><UserText>{item.audience}</UserText></td>
              <td><span className="odm-badge" data-removed={item.removed || !!item.retired}>{status}</span></td>
              <td><div className="odm-actions">
                {shared
                  ? <button type="button" className="odm-icon" title={t("office.admin.library.edit")} aria-label={t("office.admin.library.edit")}
                    onClick={() => edit(shared)} disabled={busy}><Pencil size={18}/></button>
                  : <button type="button" className="odm-text-action" onClick={() => setDialog({ item })} disabled={busy || !selected}>
                    {t(item.removed ? "office.admin.library.restore" : "office.admin.library.remove")}
                  </button>}
                <Popover align="end" label={t("office.admin.library.actions", { name: item.title })} icon={<EllipsisVertical size={18}/>}>
                  <button type="button" onClick={() => setDialog({ item, preview: true })}><Eye size={18}/>{t("office.admin.library.preview")}</button>
                  {shared && <button type="button" disabled={busy} onClick={() => void update(item)}>
                    {item.removed ? <RotateCcw size={18}/> : <Archive size={18}/>}
                    {t(item.removed ? "office.admin.docMgmt.restoreTemplate" : "office.admin.docMgmt.archiveTemplate")}
                  </button>}
                  {shared && <button type="button" disabled={busy} onClick={() => setDialog({ item })}>
                    <Trash2 size={18}/>{t("office.admin.docMgmt.deleteTemplate")}
                  </button>}
                </Popover>
              </div></td>
            </tr>;
          })}
        </tbody>
      </table>
      {!shown.length && <p className="odm-empty">{t("office.admin.library.noMatches")}</p>}
      {shown.length > 0 && <div className="odm-pages">
        <span>{t("office.admin.library.range", { start: start + 1, end: start + shown.length, count: filtered.length })}</span>
        <button type="button" className="odm-icon" aria-label={t("office.admin.library.previous")} disabled={!current}
          onClick={() => setPage(current - 1)}><ChevronLeft size={20}/></button>
        <button type="button" className="odm-icon" aria-label={t("office.admin.library.next")} disabled={current === last}
          onClick={() => setPage(current + 1)}><ChevronRight size={20}/></button>
      </div>}
    </div>
    {dialog && <Modal className={dialog.preview ? "odm-inspect" : "odm-confirm"} labelledBy="odm-dialog-title" onClose={() => { if (!busy) close(); }}>
      <div className="odm-list-head"><h2 id="odm-dialog-title"><UserText>{dialog.item.title}</UserText></h2>
        <button type="button" className="odm-icon" onClick={close} disabled={busy} aria-label={t("workspace.close")}><X size={20}/></button>
      </div>
      {dialog.preview ? <>
        <p className="odm-muted"><UserText>{dialog.item.shared?.description || dialog.item.detail}</UserText></p>
        <Picture item={dialog.item} large/>
      </> : <>
        {dialog.item.shared && <p className="odm-muted"><UserText>{dialog.item.detail}</UserText> · <UserText>{dialog.item.audience}</UserText></p>}
        <p>{dialog.item.shared ? t("office.admin.library.confirmDelete")
          : t(dialog.item.removed ? "office.admin.library.confirmRestore" : "office.admin.library.confirmHide", { audience: selected?.name ?? "" })}</p>
        {error && <p className="ad-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="ad-button" onClick={close} disabled={busy}>{t("office.admin.library.cancel")}</button>
          <button type="button" className="ad-button primary" disabled={busy} onClick={() => void update(dialog.item, true)}>
            {dialog.item.shared ? t("office.admin.docMgmt.deleteTemplate")
              : t(dialog.item.removed ? "office.admin.library.restore" : "office.admin.library.remove")}
          </button>
        </div>
      </>}
    </Modal>}
  </section>;
}
