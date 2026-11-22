import { Suspense, useEffect, useSyncExternalStore } from "react";
import { useSession } from "./account";
import { apps, panelLabel, turnedOff, type AppManifest } from "./apps";
import { useLocale } from "./i18n";
import "./panels.css";

/*
 * The side panels apps contribute (`AppManifest.panel`): a button for each in the header of every app and editor,
 * beside the apps launcher as Google puts Gemini's, and the one that is open on the right of the page. The page
 * narrows beside it, so nothing of it is covered. Which panel is open stays as the person moves between pages, as
 * Gemini's panel does, and is forgotten when the page is reloaded.
 */

let open: string | undefined;
const listeners = new Set<() => void>();
const set = (id: string | undefined) => {
  open = id;
  for (const listener of listeners) listener();
};

export const openPanel = (id: string) => set(id);
export const closePanel = () => set(undefined);
export const togglePanel = (id: string) => set(open === id ? undefined : id);
/** The id of the app whose panel is open. */
export function useOpenPanel() {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => open);
}

/** The apps with a panel the person's organization has on. */
function usePanelApps(): AppManifest[] {
  const who = useSession();
  return apps().filter((app) => app.panel && app.state !== "planned" && !turnedOff(app, who?.servicesOff));
}

/** The buttons that open the panels, for a header. */
export function PanelButtons() {
  const locale = useLocale();
  const shown = usePanelApps();
  const current = useOpenPanel();
  return <>{shown.map((app) => {
    const Icon = app.panel!.icon;
    const label = panelLabel(app, locale);
    return <button key={app.id} type="button" className="panel-button" aria-label={label} title={label} aria-pressed={current === app.id}
      data-panel={app.id} onClick={() => togglePanel(app.id)}><Icon size={24}/></button>;
  })}</>;
}

/** The open panel, on the right of the page. */
export function PanelHost() {
  const current = useOpenPanel();
  const app = usePanelApps().find((entry) => entry.id === current);
  useEffect(() => {
    document.body.classList.toggle("panel-open", Boolean(app));
    return () => document.body.classList.remove("panel-open");
  }, [app]);
  if (!app) return null;
  const { Panel, label } = app.panel!;
  return <aside className="side-panel" aria-label={panelLabel(app) || label} data-panel={app.id}>
    <Suspense fallback={<div className="side-panel-loading" role="status"/>}>
      <Panel app={app} close={closePanel}/>
    </Suspense>
  </aside>;
}
