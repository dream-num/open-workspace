import { Suspense, useId, type ReactNode } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { useBrand } from "@open-workspace/client-core/brand";
import type { PageSurfaceProps } from "@open-workspace/client-core/frames/places";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { chooseInterfaceLocale, nextInterfaceLocale } from "@open-workspace/client-core/localization";
import { AppPanels } from "@open-workspace/client-core/panels";
import { AppDisplayName, AppsLauncher, appPath, ProductIcon } from "@open-workspace/client-core/shell";
import { ShellBarFrame } from "./ShellBarFrame";

/**
 * Google Workspace's page surface (U6): renders the inline top bar (either the standard `ShellBarFrame` or an
 * app's custom inline header such as Drive/Chat/Mail/Meet) directly inside the page container so Google's exact
 * measured geometry and CSS grids stay unchanged.
 */
export function PageSurface({
  app,
  brand,
  className,
  rootRef,
  style,
  barLeading,
  barSearch,
  barNavigation,
  barActions,
  barAfterLauncher,
  helpExtras,
  accountStatus,
  accountItems,
  accountOrganization,
  sidebar,
  aside,
  overlays,
  chrome,
  children,
}: PageSurfaceProps) {
  const markLabel = useId();
  const t = useT();
  const locale = useLocale();
  const organization = useBrand();

  const renderBar = chrome?.bar !== false && Boolean(app || chrome?.barClassName);
  const Tag = chrome?.as ?? "div";
  const CompanionRail = app?.id === "chat" ? appById("mail")?.companionRail : undefined;

  if (!renderBar) {
    if (!className && !sidebar && !aside && !overlays && !rootRef && !style) {
      return <>{children}</>;
    }
    return (
      <Tag ref={rootRef as never} className={className} style={style}>
        {chrome?.bodyClassName ? (
          <div className={chrome.bodyClassName}>
            {sidebar}
            {children}
            {aside}
          </div>
        ) : (
          <>
            {sidebar}
            {children}
            {aside}
          </>
        )}
        {overlays}
      </Tag>
    );
  }

  const showOrg = accountOrganization ?? !brand;
  const accountNode = chrome?.account !== false ? (
    <AccountMenu organization={showOrg} status={accountStatus}>{accountItems}</AccountMenu>
  ) : undefined;

  let bar: ReactNode;
  if (chrome?.barClassName) {
    const href = chrome.logoHref ?? (app ? appPath(app) : "#/");
    const mark = app ? (
      <a className={chrome.logoClassName ?? "ph-logo"} href={href} title={chrome.logoLabel} aria-label={chrome.logoLabel}>
        <ProductIcon kind={app.id} size={40}/>
        <span>{chrome.logoText ?? <AppDisplayName app={app}/>}</span>
      </a>
    ) : null;
    const panelsMode = chrome.appPanels ?? "before";
    const startContent = chrome.barStartClassName ? (
      <div className={chrome.barStartClassName}>{barLeading}{mark}</div>
    ) : (
      <>{barLeading}{mark}</>
    );
    const middleContent = barNavigation ?? barSearch ?? (chrome.barClassName === "ch-bar" ? <div/> : null);
    bar = (
      <header className={chrome.barClassName}>
        {startContent}
        {middleContent}
        <div className={chrome.barEndClassName ?? "ph-bar-end"}>
          {barActions}
          {panelsMode === "before" && app && <AppPanels current={app.id}/>}
          {chrome.launcher !== false && app && (
            <AppsLauncher
              current={app.id}
              help={helpExtras}
              beforeLauncher={panelsMode === "inside" ? <AppPanels current={app.id}/> : undefined}
            />
          )}
          {barAfterLauncher}
          {accountNode}
        </div>
      </header>
    );
  } else if (app) {
    const other = chrome?.language === false ? undefined : nextInterfaceLocale(locale);
    const logo = brand ? brand.logo ?? organization?.logo?.url : undefined;
    const panelsMode = chrome?.appPanels ?? "before";
    bar = (
      <ShellBarFrame
        drawer={barLeading}
        variant={chrome?.variant ?? (brand ? "branded" : undefined)}
        mark={(
          <a className={chrome?.logoClassName ?? "ph-logo"} href={chrome?.logoHref ?? appPath(app)} aria-labelledby={markLabel}>
            {logo ? <img className="ph-brand-logo" src={logo} alt=""/> : <ProductIcon kind={app.id} size={40}/>}
            <span id={markLabel}>{chrome?.logoText ?? brand?.name ?? <AppDisplayName app={app}/>}</span>
          </a>
        )}
        navigation={barNavigation}
        search={barSearch}
        language={other && (
          <button
            type="button"
            className="ph-language"
            aria-label={`${t("workspace.language")}: ${other.label}`}
            title={t("workspace.language")}
            onClick={() => chooseInterfaceLocale(other.tag)}
          >
            {other.label}
          </button>
        )}
        panels={(
          <>
            {barActions}
            {panelsMode === "before" && <AppPanels current={app.id}/>}
          </>
        )}
        launcher={chrome?.launcher !== false ? (
          <>
            <AppsLauncher
              current={app.id}
              help={helpExtras}
              beforeLauncher={panelsMode === "inside" ? <AppPanels current={app.id}/> : undefined}
            />
            {barAfterLauncher}
          </>
        ) : barAfterLauncher}
        account={accountNode}
      />
    );
  }

  return (
    <Tag ref={rootRef as never} className={className} style={style}>
      {bar}
      {chrome?.bodyClassName ? (
        <div className={chrome.bodyClassName}>
          {CompanionRail && <Suspense fallback={null}><CompanionRail/></Suspense>}
          {sidebar}
          {children}
          {aside}
        </div>
      ) : (
        <>
          {sidebar}
          {children}
          {aside}
        </>
      )}
      {overlays}
    </Tag>
  );
}
