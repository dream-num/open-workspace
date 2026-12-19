import { useEffect, useState } from "react";
import type { HiddenStarter, LibraryManagement, LibraryType, OrgTemplateSummary } from "@open-workspace/core/document-management";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { Layers, List, Plus } from "@open-workspace/client-core/ui/icons";
import { TemplateTypes } from "./TemplateTypes";
import { TemplateLibraryList } from "./TemplateLibraryList";
import { TemplatePublishDialog } from "./TemplatePublishDialog";
import "./admin-doc-mgmt.css";

export default function AdminDocumentManagement() {
  const t = useT();
  const [view, setView] = useState<"templates" | "types">("templates");
  const [library, setLibrary] = useState<LibraryManagement>();
  const [templates, setTemplates] = useState<OrgTemplateSummary[]>([]);
  const [hidden, setHidden] = useState<HiddenStarter[]>([]);
  const [selectedType, setSelectedType] = useState("");
  const [dialog, setDialog] = useState<"new" | OrgTemplateSummary>();
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function loadTemplates(created?: LibraryType) {
    try {
      setError("");
      const [access, list, removed] = await Promise.all([
        callCapability<LibraryManagement>("office.template.type.list", {}),
        callCapability<OrgTemplateSummary[]>("office.template.org.list", { includeArchived: true, managedOnly: true }),
        callCapability<HiddenStarter[]>("office.template.builtin.hidden", { managedOnly: true }),
      ]);
      setLibrary(access);
      // Member galleries honor type order. In Admin a new entry belongs on page one,
      // and editing it later should not move the row to another page.
      setTemplates([...list].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)));
      setHidden(removed);
      if (created) setSelectedType(created.id);
    } catch (err) {
      setError(t(errorText(err)));
    }
  }

  useEffect(() => { void loadTemplates(); }, []);

  function navigate(destination: typeof view) {
    setNotice("");
    setView(destination);
  }

  async function published(updated: boolean) {
    setDialog(undefined);
    if (!updated) setCatalogVersion(value => value + 1);
    setNotice(t(updated ? "office.admin.docMgmt.templateUpdated" : "office.admin.docMgmt.templatePublished"));
    await loadTemplates();
  }

  return <div className="odm-library">
    <div className="odm-heading">
      <div>
        <h1>{t("office.admin.docMgmt.title")}</h1>
        <p className="ad-lead">{t("office.admin.docMgmt.lead")}</p>
      </div>
      {view === "templates" && <button type="button" className="ad-button primary" onClick={() => setDialog("new")}
        disabled={!library || !library.organization && !library.types.some(type => !type.archived)}>
        <Plus size={20}/>{t("office.admin.library.add")}
      </button>}
    </div>
    <div className="odm-views">
      <button type="button" aria-pressed={view === "templates"} onClick={() => navigate("templates")}>
        <List size={18}/>{t("office.admin.library.templates")}
      </button>
      <button type="button" aria-pressed={view === "types"} onClick={() => navigate("types")}>
        <Layers size={18}/>{t("office.admin.library.manage")}
      </button>
    </div>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {!library && !error && <LoadingBar/>}
    {library && view === "templates" && <TemplateLibraryList key={catalogVersion} library={library} templates={templates} hidden={hidden}
      edit={setDialog} refresh={loadTemplates} onNotice={setNotice}/>}
    {library && view === "types" && <TemplateTypes library={library} refresh={loadTemplates}/>}
    {dialog && library && <TemplatePublishDialog library={library} initialType={selectedType}
      editing={dialog === "new" ? undefined : dialog} onSaved={published}
      onClose={partial => { if (partial) void published(false); else setDialog(undefined); }}/>}
  </div>;
}
