import { createContext, useContext, useId, useRef, type ReactNode } from "react";
import { AccountMenu } from "../AccountMenu";
import type { AppManifest } from "../apps";
import { useBrand } from "../brand";
import { useLocale, useT } from "../i18n";
import { chooseInterfaceLocale, interfaceLocales } from "../localization";
import { AppPanels } from "../panels";
import { AppDisplayName, AppsLauncher, appPath, ProductIcon } from "../shell";
import { Search, X } from "../ui/icons";
import { shellBarFrame } from "../frames/own";
import { useInsidePageSurface } from "../frames/PageSurface";

/**
 * When an account settings page is wrapped in `AccountShell`, the shell renders the single full-width `ProductBar`
 * above the left navigation column and sets this context to `true` so the page's own `ProductBar` does not duplicate it.
 */
export const InsideAccountShell = createContext(false);

/**
 * The bar across the top of an app's page, as Google's products have it: the product's mark and name, which lead to
 * its home; a search box when the app has one; the language, the apps launcher and the account. Drive and the file
 * apps' home pages draw their own, with the drawer they open.
 */
export function ProductBar({ app, search, brand, navigation, drawer }: {
  app: AppManifest;
  /** The button that opens the page's navigation drawer, before the product mark. */
  drawer?: ReactNode;
  search?: { label: string; value: string; onChange: (value: string) => void };
  /**
   * A name and a picture of the organization's own in place of the product's, for a page that is the organization's
   * rather than a product's, as its company home is. The picture is an image's address; without one the
   * organization's own logo stands there (brand.ts), and without that the product's mark stays beside the name.
   */
  brand?: { name: string; logo?: string | null };
  /** The page's own navigation, drawn in the middle of the bar where a product has its search, and under it on a phone. */
  navigation?: ReactNode;
}) {
  const markLabel = useId();
  const insideAccountShell = useContext(InsideAccountShell);
  const insidePageSurface = useInsidePageSurface();
  const t = useT();
  const locale = useLocale();
  const other = interfaceLocales().find((choice) => choice !== locale);
  const field = useRef<HTMLInputElement>(null);
  // A page of the organization's own falls back to the organization's brand, and then shows its logo once, here.
  const organization = useBrand();
  if (insideAccountShell || insidePageSurface) return null;
  const logo = brand ? brand.logo ?? organization?.logo?.url : undefined;
  const Bar = shellBarFrame();
  return <Bar drawer={drawer} variant={brand ? "branded" : undefined}
    mark={<a className="ph-logo" href={appPath(app)} aria-labelledby={markLabel}>
      {logo ? <img className="ph-brand-logo" src={logo} alt=""/> : <ProductIcon kind={app.id} size={40}/>}
      <span id={markLabel}>{brand?.name ?? <AppDisplayName app={app}/>}</span>
    </a>}
    navigation={navigation}
    search={search && <form className="ph-search" role="search" onSubmit={event => { event.preventDefault(); field.current?.focus(); }}>
      <button type="submit" aria-label={t("workspace.search")} title={t("workspace.search")}><Search size={22}/></button>
      <input ref={field} type="search" placeholder={search.label} aria-label={search.label} value={search.value}
        onChange={(event) => search.onChange(event.target.value)}/>
      {search.value && <button type="button" aria-label={t("workspace.clearSearch")} title={t("workspace.clearSearch")}
        onClick={() => { search.onChange(""); field.current?.focus(); }}><X size={22}/></button>}
    </form>}
    language={other && <button type="button" className="ph-language" aria-label={`${t("workspace.language")}: ${other === "en-US" ? "EN" : "中文"}`} title={t("workspace.language")}
      onClick={() => chooseInterfaceLocale(other)}>{other === "en-US" ? "EN" : "中文"}</button>}
    panels={<AppPanels current={app.id}/>}
    launcher={<AppsLauncher current={app.id}/>}
    account={<AccountMenu organization={!brand}/>}/>;
}
