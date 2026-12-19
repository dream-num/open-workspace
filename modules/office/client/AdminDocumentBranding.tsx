import { useEffect, useState } from "react";
import {
  BRANDING_FONTS, SLIDE_THEMES, type BrandingDefaultsSettings, type BrandingFontChoice, type SlideThemeChoice,
} from "@open-workspace/core/document-management";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./admin-doc-mgmt.css";

export default function AdminDocumentBranding() {
  const t = useT();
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

  useEffect(() => { void loadBranding(); }, []);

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

  return <section className="odm-section odm-branding" aria-labelledby="odm-branding-heading">
    <h1 id="odm-branding-heading">{t("office.admin.docMgmt.brandingTitle")}</h1>
    <p className="ad-lead">{t("office.admin.docMgmt.brandingLead")}</p>
    {brandingError && <p className="ad-error" role="alert">{brandingError}</p>}
    {brandingNotice && <p className="ad-message" role="status">{brandingNotice}</p>}
    {!branding && !brandingError && <LoadingBar/>}
    {branding && <form className="odm-card" onSubmit={saveBranding}>
      <label className="ad-switch">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)}/>
        <span>{t("office.admin.docMgmt.enableBranding")}</span>
      </label>
      <label className="ad-switch">
        <input type="checkbox" checked={useOrgBrand} onChange={(e) => setUseOrgBrand(e.target.checked)}/>
        <span>{t("office.admin.docMgmt.useOrgBrand")}</span>
      </label>
      <div className="odm-pair">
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
            <span className="odm-swatch" style={{ background: branding.effective.accentColor }} title={branding.effective.accentColor}/>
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
      </div>
      <label className="ad-switch">
        <input type="checkbox" checked={sheetHeaderStyle} onChange={(e) => setSheetHeaderStyle(e.target.checked)}/>
        <span>{t("office.admin.docMgmt.sheetHeaderStyle")}</span>
      </label>
      <div className="odm-preview">
        <strong>{t("office.admin.docMgmt.effectivePreview")}</strong>
        <span>{t("office.admin.docMgmt.effectiveSummary", {
          font: branding.effective.fontFamily,
          color: branding.effective.accentColor,
          header: branding.effective.headerText ?? t("office.admin.docMgmt.headerNone"),
          theme: t(`office.admin.docMgmt.slideTheme.${branding.effective.slideTheme}`),
        })}</span>
      </div>
      <div className="odm-inline">
        <button type="submit" className="ad-button primary" disabled={brandingBusy}>{t("office.admin.docMgmt.saveBranding")}</button>
      </div>
    </form>}
  </section>;
}
