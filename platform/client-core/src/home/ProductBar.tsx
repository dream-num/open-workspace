import { useRef } from "react";
import { AccountMenu } from "../AccountMenu";
import { appName, type AppManifest } from "../apps";
import { setLocale, useLocale, useT } from "../i18n";
import { AppsLauncher, appPath, ProductIcon } from "../shell";
import { Search, X } from "../ui/icons";
import "./home.css";

/**
 * The bar across the top of an app's page, as Google's products have it: the product's mark and name, which lead to
 * its home; a search box when the app has one; the language, the apps launcher and the account. Drive and the file
 * apps' home pages draw their own, with the drawer they open.
 */
export function ProductBar({ app, search }: {
  app: AppManifest;
  search?: { label: string; value: string; onChange: (value: string) => void };
}) {
  const t = useT();
  const locale = useLocale();
  const field = useRef<HTMLInputElement>(null);
  return <header className="ph-bar">
    <div className="ph-bar-start">
      <a className="ph-logo" href={appPath(app)}><ProductIcon kind={app.id} size={40}/><span>{appName(app, locale)}</span></a>
    </div>
    {search ? <form className="ph-search" role="search" onSubmit={(event) => event.preventDefault()}>
      <button type="submit" aria-label={t("workspace.search")} title={t("workspace.search")}><Search size={22}/></button>
      <input ref={field} type="search" placeholder={search.label} aria-label={search.label} value={search.value}
        onChange={(event) => search.onChange(event.target.value)}/>
      {search.value && <button type="button" aria-label={t("workspace.clearSearch")} title={t("workspace.clearSearch")}
        onClick={() => { search.onChange(""); field.current?.focus(); }}><X size={22}/></button>}
    </form> : <div/>}
    <div className="ph-bar-end">
      <button type="button" className="ph-language" aria-label={t("workspace.language")} title={t("workspace.language")}
        onClick={() => setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}>{locale === "zh-CN" ? "EN" : "中文"}</button>
      <AppsLauncher current={app.id}/>
      <AccountMenu/>
    </div>
  </header>;
}
