import { useContext } from "react";
import { CompactNavigation } from "@open-workspace/client-core/interface";
import type { PageSurfaceProps } from "@open-workspace/client-core/frames/places";
import { AppPanels } from "@open-workspace/client-core/panels";
import { AppDisplayName, appPath } from "@open-workspace/client-core/shell";

/**
 * Slack-style page surface (U9, docs/ui/slack/shell.md):
 * Implements the four canonical templates from declarative `<PageSurface>` regions:
 * - S1 (`s1`): standard 260px tinted sidebar (228px at 1024px) flush against the 6px-rounded content sheet
 * - S2 (`s2`): wide 340px master-detail sidebar flush against the content sheet
 * - S3 (`s3`): no-sidebar full-width 6px-rounded sheet
 * - S4 (`s4`): `mode="file"` full-width task/editor sheet (`barSearch` still lifts to the outer 40px bar)
 */
export function PageSurface({
  mode,
  app,
  title,
  brand,
  className,
  rootRef,
  style,
  barLeading,
  barNavigation,
  barActions,
  barAfterLauncher,
  sidebarHeader,
  sidebarAction,
  sidebar,
  sidebarWidth,
  aside,
  overlays,
  chrome,
  children,
}: PageSurfaceProps) {
  const compact = useContext(CompactNavigation) && mode === "workspace";
  const Tag = chrome?.as ?? "div";

  if (mode === "immersive" || mode === "outside") {
    if (!className && !sidebar && !aside && !overlays && !rootRef && !style) {
      return <>{children}</>;
    }
    return (
      <Tag ref={rootRef as never} className={className} style={style}>
        {sidebar}
        {children}
        {aside}
        {overlays}
      </Tag>
    );
  }

  const template = mode === "file"
    ? "s4"
    : sidebar
      ? (sidebarWidth === "wide" ? "s2" : "s1")
      : "s3";

  const hasSidebar = Boolean(sidebar) && mode !== "file";
  const resolvedTitle = title ?? chrome?.logoText ?? brand?.name ?? (app ? <AppDisplayName app={app}/> : undefined);
  const titleHref = chrome?.logoHref ?? (app ? appPath(app) : "#/");

  // Pages with `chrome.bar === false` (editors, ProductHome, RequestsPage) own their own inner header inside the sheet.
  const showSheetHeader = chrome?.bar !== false && (
    Boolean(barLeading)
    || Boolean(barNavigation)
    || Boolean(barActions)
    || Boolean(barAfterLauncher)
    || (!hasSidebar && Boolean(resolvedTitle))
  );

  return (
    <Tag
      ref={rootRef as never}
      className={["ow-slack-root", className].filter(Boolean).join(" ")}
      style={style}
      data-template={template}
    >
      <div className="ow-slack-surface" data-template={template} data-app={app?.id}>
        {hasSidebar && !compact && (
          <aside className="ow-slack-sidebar" data-width={sidebarWidth ?? "default"}>
            <div className="ow-slack-sidebar-head">
              {sidebarHeader ?? (resolvedTitle ? (
                <a className="ow-slack-sidebar-title" href={titleHref}>{resolvedTitle}</a>
              ) : null)}
              {sidebarAction && <div className="ow-slack-side-action">{sidebarAction}</div>}
            </div>
            <div className="ow-slack-sidebar-body">{sidebar}</div>
          </aside>
        )}
        <div className="ow-slack-sheet">
          {showSheetHeader && (
            <header className="ow-slack-sheet-head">
              <div className="ow-slack-sheet-start">
                {barLeading}
                {(!hasSidebar || (compact && barLeading)) && resolvedTitle && (
                  <a className="ow-slack-sheet-title" href={titleHref}>{resolvedTitle}</a>
                )}
              </div>
              {barNavigation && <div className="ow-slack-sheet-nav">{barNavigation}</div>}
              <div className="ow-slack-sheet-end">
                {barActions}
                {app && chrome?.appPanels !== "none" && <AppPanels current={app.id}/>}
                {barAfterLauncher}
              </div>
            </header>
          )}
          <div className={compact && chrome?.bodyClassName ? "ow-slack-compact-body " + chrome.bodyClassName : "ow-slack-sheet-body"}>
            {compact && sidebar}
            {children}
            {aside}
          </div>
        </div>
      </div>
      {overlays}
    </Tag>
  );
}
