import { useEffect, useState } from "react";
import {
  BRANDING_FONTS, SLIDE_THEMES,
  type LibraryType, type LibraryManagement, type HiddenStarter, type BrandingDefaultsSettings, type BrandingFontChoice, type OrgTemplateSummary, type SlideThemeChoice,
} from "@open-workspace/core/document-management";
import { holdsPrivilege, isSuperAdministrator, useAdminGrants } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Layers, List, Palette, Plus } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { TemplateTypes } from "./TemplateTypes";
import { TemplateLibraryList } from "./TemplateLibraryList";
import { TemplatePublishDialog } from "./TemplatePublishDialog";
import "./admin-doc-mgmt.css";

export default function AdminDocumentManagement() {
  const t = useT();
  const grants = useAdminGrants();
  const brandingAllowed = !grants || isSuperAdministrator(grants) || holdsPrivilege(grants, adminPrivilegeIds.officeTemplatesManage);

  /* ---- Branded document defaults state ---- */
  const [branding, setBranding] = useState<BrandingDefaultsSettings>();
  const [enabled, setEnabled] = useState(false);
  const [useOrgBrand, setUseOrgBrand] = useState(true);
  const [fontFamily, setFontFamily] = useState<BrandingFontChoice>("inherit");
  const [accentColor, setAccentColor] = useState("inherit");
  const [headerText, setHeaderText] = useState("inherit");
  const [slideTheme, setSlideTheme] = useState<SlideThemeChoice>("light");
  const [sheetHeaderStyle, setSheetHeaderStyle] = useState(true);
  const [brandingBusy, setBrandingBusy] = useState(false);
  const [brandingError, setBrandingError] = useState("");
  const [brandingNotice, setBrandingNotice] = useState("");

  const [view, setView] = useState<"templates" | "types" | "branding">("templates");
  const [library, setLibrary] = useState<LibraryManagement>();
  const [templates, setTemplates] = useState<OrgTemplateSummary[]>([]);
  const [hidden, setHidden] = useState<HiddenStarter[]>([]);
  const [selectedType, setSelectedType] = useState("");
  const [dialog, setDialog] = useState<"new" | OrgTemplateSummary>();
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function loadBranding() {
    try {
      const data = await callCapability<BrandingDefaultsSettings>("office.branding.defaults.get", {});
      setBranding(data);
      setEnabled(data.enabled);
      setUseOrgBrand(data.useOrgBrand);
      setFontFamily(data.fontFamily);
      setAccentColor(data.accentColor);
      setHeaderText(data.headerText);
      setSlideTheme(data.slideTheme);
      setSheetHeaderStyle(data.sheetHeaderStyle);
    } catch (err) {
      setBrandingError(t(errorText(err)));
    }
  }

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

  useEffect(() => {
    if (brandingAllowed) void loadBranding();
    void loadTemplates();
  }, [brandingAllowed]);

  async function saveBranding(event: React.FormEvent) {
    event.preventDefault();
    setBrandingBusy(true);
    setBrandingError("");
    setBrandingNotice("");
    try {
      const updated = await callCapability<BrandingDefaultsSettings>("office.branding.defaults.set", {
        enabled,
        useOrgBrand,
        fontFamily,
        accentColor: accentColor.trim() || "inherit",
        headerText: headerText.trim() || "none",
        slideTheme,
        sheetHeaderStyle,
      });
      setBranding(updated);
      setBrandingNotice(t("office.admin.docMgmt.brandingSaved"));
    } catch (err) {
      setBrandingError(t(errorText(err)));
    } finally {
      setBrandingBusy(false);
    }
  }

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
      {brandingAllowed && <button type="button" aria-pressed={view === "branding"} onClick={() => navigate("branding")}>
        <Palette size={18}/>{t("office.admin.library.branding")}
      </button>}
    </div>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {library && view === "templates" && <TemplateLibraryList key={catalogVersion} library={library} templates={templates} hidden={hidden}
      edit={setDialog} refresh={loadTemplates} onNotice={setNotice}/>}
    {library && view === "types" && <TemplateTypes library={library} refresh={loadTemplates}/>}
    {dialog && library && <TemplatePublishDialog library={library} initialType={selectedType}
      editing={dialog === "new" ? undefined : dialog} onSaved={published}
      onClose={partial => { if (partial) void published(false); else setDialog(undefined); }}/>}
    {view === "branding" && brandingAllowed && <section className="odm-section" aria-labelledby="odm-branding-heading">
      <h2 id="odm-branding-heading">{t("office.admin.docMgmt.brandingTitle")}</h2>
      <p className="odm-muted">{t("office.admin.docMgmt.brandingLead")}</p>
      {brandingError && <p className="ad-error" role="alert">{brandingError}</p>}
      {brandingNotice && <p className="ad-message" role="status">{brandingNotice}</p>}
      <form className="odm-card" onSubmit={saveBranding}>
        <label className="ad-switch">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)}/>
          <span>{t("office.admin.docMgmt.enableBranding")}</span>
        </label>
        <label className="ad-switch">
          <input type="checkbox" checked={useOrgBrand} onChange={(e) => setUseOrgBrand(e.target.checked)}/>
          <span>{t("office.admin.docMgmt.useOrgBrand")}</span>
        </label>
        <div className="odm-row">
          <label htmlFor="odm-font">{t("office.admin.docMgmt.fontFamily")}</label>
          <SelectControl id="odm-font" className="ad-input" value={fontFamily} onChange={(e) => setFontFamily(e.target.value as BrandingFontChoice)}>
            {BRANDING_FONTS.map((font) => <option key={font} value={font}>{font === "inherit" ? t("office.admin.docMgmt.inherit") : font}</option>)}
          </SelectControl>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-accent">{t("office.admin.docMgmt.accentColor")}</label>
          <div className="odm-inline">
            <input id="odm-accent" className="ad-input" value={accentColor} onChange={(e) => setAccentColor(e.target.value)} placeholder={t("office.admin.docMgmt.accentPlaceholder")}/>
            {branding && <span className="odm-swatch" style={{ background: branding.effective.accentColor }} title={branding.effective.accentColor}/>}
          </div>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-header">{t("office.admin.docMgmt.headerText")}</label>
          <input id="odm-header" className="ad-input" value={headerText} onChange={(e) => setHeaderText(e.target.value)} placeholder={t("office.admin.docMgmt.headerPlaceholder")}/>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-slide-theme">{t("office.admin.docMgmt.slideTheme")}</label>
          <SelectControl id="odm-slide-theme" className="ad-input" value={slideTheme} onChange={(e) => setSlideTheme(e.target.value as SlideThemeChoice)}>
            {SLIDE_THEMES.map((theme) => <option key={theme} value={theme}>{t(`office.admin.docMgmt.slideTheme.${theme}`)}</option>)}
          </SelectControl>
        </div>
        <label className="ad-switch">
          <input type="checkbox" checked={sheetHeaderStyle} onChange={(e) => setSheetHeaderStyle(e.target.checked)}/>
          <span>{t("office.admin.docMgmt.sheetHeaderStyle")}</span>
        </label>
        {branding && <div className="odm-preview">
          <strong>{t("office.admin.docMgmt.effectivePreview")}</strong>
          <span>{t("office.admin.docMgmt.effectiveSummary", {
            font: branding.effective.fontFamily,
            color: branding.effective.accentColor,
            header: branding.effective.headerText ?? t("office.admin.docMgmt.headerNone"),
            theme: t(`office.admin.docMgmt.slideTheme.${branding.effective.slideTheme}`),
          })}</span>
        </div>}
        <div className="odm-inline">
          <button type="submit" className="ad-button primary" disabled={brandingBusy}>{t("office.admin.docMgmt.saveBranding")}</button>
        </div>
      </form>
    </section>}
  </div>;
}
