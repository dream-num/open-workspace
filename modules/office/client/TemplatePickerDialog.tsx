import { useEffect, useMemo, useState } from "react";
import { isOrgTemplateKind, type CreationPolicy, type OrgTemplateSummary } from "@open-workspace/core/document-management";
import { describe, kindById, templateText } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { TemplatePicture } from "@open-workspace/client-core/covers";
import type { AppActions, EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { nounParams, useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Miniature } from "@open-workspace/client-core/Miniature";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { nameFilter } from "@open-workspace/client-core/names";
import { errorText, Modal, ProductIcon } from "@open-workspace/client-core/shell";
import { filesChanged, markFreshFile, sharingHere } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { Search, X } from "@open-workspace/client-core/ui/icons";
import "./pickers.css";

type Tab = "general" | "org";

/**
 * In-editor template gallery opened from File › New › From a template, scoped strictly to the current
 * Office product kind (mirroring Google Docs/Sheets/Slides) with both built-in and organization templates.
 */
export function TemplatePickerDialog({ file, onClose, app }: EditorDialogProps & { app: AppActions }) {
  const t = useT();
  const locale = useLocale();
  const kind = file.kind;
  const made = kindById(kind);
  const supportsOrg = sharingHere() && isOrgTemplateKind(kind);

  const [tab, setTab] = useState<Tab>("general");
  const [query, setQuery] = useState("");
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [orgTemplates, setOrgTemplates] = useState<OrgTemplateSummary[]>();
  const [policy, setPolicy] = useState<CreationPolicy>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!sharingHere()) return;
    let alive = true;
    callCapability<CreationPolicy>("drive.policy.creation.get")
      .then((value) => { if (alive) setPolicy(value); })
      .catch(() => undefined);
    if (supportsOrg) {
      callCapability<{ id: string }[]>("office.template.builtin.hidden", { kind })
        .then((list) => { if (alive) setHidden(new Set(list.map((item) => item.id))); })
        .catch(() => undefined);
      callCapability<OrgTemplateSummary[]>("office.template.org.list", { kind })
        .then((list) => { if (alive) setOrgTemplates(list); })
        .catch(() => { if (alive) setOrgTemplates([]); });
    }
    return () => { alive = false; };
  }, [kind, supportsOrg]);

  const disabledReason = policy
    ? (!policy.allowFileCreation ? (policy.reason ?? t("workspace.creationDisabled")) : policy.disabledKinds[kind])
    : undefined;

  const matches = useMemo(() => nameFilter(query, locale), [query, locale]);
  const general = useMemo(() => (made?.templates ?? [])
    .filter((entry) => !hidden.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      title: templateText(kind, entry, "name", locale),
      subtitle: templateText(kind, entry, "subtitle", locale),
    }))
    .filter((item) => matches(`${item.title} ${item.subtitle}`)), [made, hidden, kind, locale, matches]);

  const orgShown = useMemo(() => (orgTemplates ?? [])
    .filter((item) => matches([item.title, item.category, item.description ?? ""].join(" "))), [orgTemplates, matches]);

  async function pickGeneral(templateId: string, name: string) {
    if (busy || disabledReason) return;
    setBusy(true);
    setError("");
    try {
      await Promise.resolve(app.newFile(kind, { templateId, name }));
      onClose();
    } catch (cause) {
      setError(t(errorText(cause)));
      setBusy(false);
    }
  }

  async function pickOrg(template: OrgTemplateSummary) {
    if (busy || disabledReason) return;
    setBusy(true);
    setError("");
    try {
      const created = await callCapability<WorkspaceFile>("office.template.org.use", {
        id: template.id,
        ...(file.parentId ? { folder: file.parentId } : {}),
      });
      markFreshFile(created.id);
      filesChanged();
      await Promise.resolve(app.openFile(created.id));
      onClose();
    } catch (cause) {
      setError(t(errorText(cause)));
      setBusy(false);
    }
  }

  const kindLabel = describe(kind, locale).label;
  const frame = made?.frame ?? "page";

  return <Modal className="app-dialog office-template-dialog" labelledBy="office-template-title" onClose={() => { if (!busy) onClose(); }}>
    <div className="office-dialog-head">
      <div className="office-dialog-title">
        <ProductIcon kind={kind} size={24}/>
        <h2 id="office-template-title">{t("office.templates.dialogTitle", nounParams(kindLabel))}</h2>
      </div>
      <button type="button" className="office-proofread-icon-btn" aria-label={t("workspace.close")} disabled={busy} onClick={onClose}>
        <X size={20}/>
      </button>
    </div>

    <div className="office-template-controls">
      {supportsOrg && <div className="office-template-tabs" role="tablist" aria-label={t("workspace.templateGallery")}>
        <button type="button" role="tab" className={`office-template-tab ${tab === "general" ? "is-active" : ""}`}
          aria-selected={tab === "general"} onClick={() => setTab("general")}>
          {t("workspace.templates.general")}
        </button>
        <button type="button" role="tab" className={`office-template-tab ${tab === "org" ? "is-active" : ""}`}
          aria-selected={tab === "org"} onClick={() => setTab("org")}>
          {t("workspace.templates.organization")}
          {orgTemplates && orgTemplates.length > 0 ? <span className="office-template-badge">{orgTemplates.length}</span> : null}
        </button>
      </div>}
      <label className="office-template-search">
        <Search size={18} aria-hidden/>
        <input type="search" value={query} placeholder={t("workspace.templates.search")} aria-label={t("workspace.templates.search")}
          onChange={(event) => setQuery(event.target.value)}/>
      </label>
    </div>

    {disabledReason && <p className="office-tools-note" role="status">{disabledReason}</p>}
    {error && <p className="error" role="alert">{error}</p>}

    <div className="office-template-body" role="tabpanel">
      {tab === "general" && (
        general.length === 0
          ? <p className="office-tools-note" role="status">{t("workspace.templates.noMatches")}</p>
          : <div className="office-template-grid" data-frame={frame}>
            {general.map((item) => <button key={item.id} type="button" className="office-template-card"
              disabled={busy || Boolean(disabledReason)} title={disabledReason || item.title}
              onClick={() => void pickGeneral(item.id, item.title)}>
              <span className="office-template-thumb"><Miniature kind={kind} templateId={item.id}/></span>
              <span className="office-template-meta">
                <strong><UserText>{item.title}</UserText></strong>
                <small><UserText>{item.subtitle}</UserText></small>
              </span>
            </button>)}
          </div>
      )}

      {tab === "org" && (
        orgTemplates === undefined
          ? <LoadingBar label={t("office.templates.loading")}/>
          : orgShown.length === 0
            ? <p className="office-tools-note" role="status">
              {t(orgTemplates.length === 0 ? "workspace.templates.organizationEmpty" : "workspace.templates.noMatches")}
            </p>
            : <div className="office-template-grid" data-frame={frame}>
              {orgShown.map((item) => <button key={item.id} type="button" className="office-template-card"
                disabled={busy || Boolean(disabledReason)} title={disabledReason || item.description || item.title}
                onClick={() => void pickOrg(item)}>
                <span className="office-template-thumb"><TemplatePicture template={item}/></span>
                <span className="office-template-meta">
                  <strong><UserText>{item.title}</UserText></strong>
                  <small><UserText>{item.category}</UserText></small>
                </span>
              </button>)}
            </div>
      )}
    </div>

    <div className="dialog-actions">
      <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("workspace.cancel")}</button>
    </div>
  </Modal>;
}
