import { useEffect, useState } from "react";
import {
  BRANDING_FONTS, ORG_TEMPLATE_KINDS, SLIDE_THEMES,
  type BrandingDefaultsSettings, type BrandingFontChoice, type OrgTemplateKind, type OrgTemplateSummary, type SlideThemeChoice,
} from "@open-workspace/core/document-management";
import { describe } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./admin-doc-mgmt.css";

export default function AdminDocumentManagement() {
  const t = useT();
  const locale = useLocale();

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

  /* ---- Organization template gallery state ---- */
  const [templates, setTemplates] = useState<OrgTemplateSummary[]>([]);
  const [tplTitle, setTplTitle] = useState("");
  const [tplCategory, setTplCategory] = useState("General");
  const [tplDescription, setTplDescription] = useState("");
  const [tplKind, setTplKind] = useState<OrgTemplateKind>("doc");
  const [tplSourceFileId, setTplSourceFileId] = useState("");
  const [tplContent, setTplContent] = useState("");
  const [tplBusy, setTplBusy] = useState(false);
  const [tplError, setTplError] = useState("");
  const [tplNotice, setTplNotice] = useState("");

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

  async function loadTemplates() {
    try {
      const list = await callCapability<OrgTemplateSummary[]>("office.template.org.list", { includeArchived: true });
      setTemplates(list);
    } catch (err) {
      setTplError(t(errorText(err)));
    }
  }

  useEffect(() => {
    void loadBranding();
    void loadTemplates();
  }, []);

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

  async function publishTemplate(event: React.FormEvent) {
    event.preventDefault();
    setTplBusy(true);
    setTplError("");
    setTplNotice("");
    try {
      const source = tplSourceFileId.trim();
      const payload: Record<string, unknown> = {
        title: tplTitle.trim(),
        category: tplCategory.trim() || "General",
        description: tplDescription.trim(),
      };
      if (source) {
        payload.sourceFileId = source;
      } else {
        payload.kind = tplKind;
        const body = tplContent.trim();
        if (body) {
          if (tplKind === "doc" || tplKind === "smartdoc") payload.text = body;
          else if (tplKind === "sheet") {
            payload.rows = body.split(/\r?\n/).map((line) => line.split(",").map((cell) => cell.trim()));
          } else if (tplKind === "slide") {
            payload.slides = [{ layout: "title_and_body", title: tplTitle.trim(), body }];
          }
        }
      }
      await callCapability("office.template.org.publish", payload);
      setTplTitle("");
      setTplDescription("");
      setTplSourceFileId("");
      setTplContent("");
      setTplNotice(t("office.admin.docMgmt.templatePublished"));
      await loadTemplates();
    } catch (err) {
      setTplError(t(errorText(err)));
    } finally {
      setTplBusy(false);
    }
  }

  async function toggleTemplateStatus(tpl: OrgTemplateSummary) {
    setTplBusy(true);
    setTplError("");
    setTplNotice("");
    try {
      await callCapability("office.template.org.update", {
        id: tpl.id,
        expectedVersion: tpl.version,
        status: tpl.status === "published" ? "archived" : "published",
      });
      setTplNotice(t("office.admin.docMgmt.templateUpdated"));
      await loadTemplates();
    } catch (err) {
      setTplError(t(errorText(err)));
    } finally {
      setTplBusy(false);
    }
  }

  async function removeTemplate(tpl: OrgTemplateSummary) {
    setTplBusy(true);
    setTplError("");
    setTplNotice("");
    try {
      await callCapability("office.template.org.delete", { id: tpl.id });
      setTplNotice(t("office.admin.docMgmt.templateDeleted"));
      await loadTemplates();
    } catch (err) {
      setTplError(t(errorText(err)));
    } finally {
      setTplBusy(false);
    }
  }

  return <>
    <h1>{t("office.admin.docMgmt.title")}</h1>
    <p className="ad-lead">{t("office.admin.docMgmt.lead")}</p>

    <div className="odm-sections">
    <section className="odm-section" aria-labelledby="odm-branding-heading">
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
    </section>

    <section className="odm-section" aria-labelledby="odm-templates-heading">
      <h2 id="odm-templates-heading">{t("office.admin.docMgmt.templatesTitle")}</h2>
      <p className="odm-muted">{t("office.admin.docMgmt.templatesLead")}</p>
      {tplError && <p className="ad-error" role="alert">{tplError}</p>}
      {tplNotice && <p className="ad-message" role="status">{tplNotice}</p>}
      <form className="odm-card" onSubmit={publishTemplate}>
        <div className="odm-row">
          <label htmlFor="odm-tpl-title">{t("office.admin.docMgmt.templateTitle")}</label>
          <input id="odm-tpl-title" className="ad-input" required value={tplTitle} onChange={(e) => setTplTitle(e.target.value)} placeholder={t("office.admin.docMgmt.templateTitlePlaceholder")}/>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-tpl-kind">{t("office.admin.docMgmt.templateKind")}</label>
          <SelectControl id="odm-tpl-kind" className="ad-input" value={tplKind} onChange={(e) => setTplKind(e.target.value as OrgTemplateKind)}>
            {ORG_TEMPLATE_KINDS.map((kind) => <option key={kind} value={kind}>{describe(kind, locale).label}</option>)}
          </SelectControl>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-tpl-category">{t("office.admin.docMgmt.templateCategory")}</label>
          <input id="odm-tpl-category" className="ad-input" value={tplCategory} onChange={(e) => setTplCategory(e.target.value)}/>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-tpl-desc">{t("office.admin.docMgmt.templateDescription")}</label>
          <input id="odm-tpl-desc" className="ad-input" value={tplDescription} onChange={(e) => setTplDescription(e.target.value)}/>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-tpl-source">{t("office.admin.docMgmt.templateSourceFile")}</label>
          <input id="odm-tpl-source" className="ad-input" value={tplSourceFileId} onChange={(e) => setTplSourceFileId(e.target.value)} placeholder={t("office.admin.docMgmt.templateSourcePlaceholder")}/>
        </div>
        <div className="odm-row">
          <label htmlFor="odm-tpl-content">{t("office.admin.docMgmt.templateContent")}</label>
          <textarea id="odm-tpl-content" className="ad-input odm-textarea" value={tplContent} onChange={(e) => setTplContent(e.target.value)} placeholder={t("office.admin.docMgmt.templateContentPlaceholder")}/>
        </div>
        <div className="odm-inline">
          <button type="submit" className="ad-button primary" disabled={tplBusy || !tplTitle.trim()}>{t("office.admin.docMgmt.publishTemplate")}</button>
        </div>
      </form>

      {templates.length === 0 ? <p className="ad-message">{t("office.admin.docMgmt.noTemplates")}</p> : <div className="ad-scroll"><table className="ad-table" aria-label={t("office.admin.docMgmt.templatesTitle")}>
        <thead>
          <tr>
            <th>{t("office.admin.docMgmt.templateTitle")}</th>
            <th>{t("office.admin.docMgmt.templateKind")}</th>
            <th>{t("office.admin.docMgmt.templateCategory")}</th>
            <th>{t("office.admin.docMgmt.templateStatus")}</th>
            <th>{t("office.admin.docMgmt.templateActions")}</th>
          </tr>
        </thead>
        <tbody>
          {templates.map((tpl) => <tr key={tpl.id}>
            <td>
              <strong><UserText>{tpl.title}</UserText></strong>
              {tpl.description && <div className="odm-muted"><UserText>{tpl.description}</UserText></div>}
            </td>
            <td>{describe(tpl.kind, locale).label}</td>
            <td><UserText>{tpl.category}</UserText></td>
            <td><span className={`ad-status${tpl.status === "archived" ? " not_loaded" : ""}`}>{t(`office.admin.docMgmt.status.${tpl.status}`)}</span></td>
            <td>
              <div className="odm-inline">
                <button type="button" className="ad-button" disabled={tplBusy} onClick={() => void toggleTemplateStatus(tpl)}>
                  {t(tpl.status === "published" ? "office.admin.docMgmt.archiveTemplate" : "office.admin.docMgmt.restoreTemplate")}
                </button>
                <button type="button" className="ad-button" disabled={tplBusy} onClick={() => void removeTemplate(tpl)}>
                  {t("office.admin.docMgmt.deleteTemplate")}
                </button>
              </div>
            </td>
          </tr>)}
        </tbody>
      </table></div>}
    </section>
    </div>
  </>;
}
