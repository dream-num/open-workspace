import { Suspense, useEffect, useState } from "react";
import { administers } from "@open-workspace/core/organization";
import { useSession } from "./account";
import { appName, apps, turnedOff, type AppManifest } from "./apps";
import { useT } from "./i18n";
import { ProductIcon } from "./shell";
import { X } from "./ui/icons";

/*
 * The side panels apps offer in every header (FLW-001): a button for each, beside the apps launcher, as Workspace
 * Studio's and Gemini's buttons sit at the top right of every Google app. A panel opens on the right of whatever page
 * is open and stays until it is closed or another one is opened. An app the organization turned off has no button.
 */

const panelled = (session: ReturnType<typeof useSession>) => apps().filter((app) => app.panel && app.state !== "planned" && !turnedOff(app, session?.servicesOff)
  && (!app.scope || session?.principal?.scopes.includes(app.scope) || (app.scope === "admin" && administers(session?.principal?.workspace?.role))));

/**
 * One panel open at a time, across the page: a header drawn again for the same app keeps it, and going to another
 * app closes it, as a panel belongs beside the page it was opened on.
 */
let opened: { panel: string; beside: string } | undefined;
const listeners = new Set<(id: string | undefined) => void>();
export function openPanel(id: string | undefined, beside = opened?.beside ?? "") {
  opened = id ? { panel: id, beside } : undefined;
  for (const listener of listeners) listener(id);
}

export function AppPanels({ current }: { current: string }) {
  const t = useT();
  const session = useSession();
  const [open, setOpen] = useState(opened?.beside === current ? opened.panel : undefined);
  useEffect(() => {
    if (opened && opened.beside !== current) openPanel(undefined);
    listeners.add(setOpen);
    return () => { listeners.delete(setOpen); };
  }, [current]);
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") openPanel(undefined); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);
  const offered = panelled(session);
  const shown: AppManifest | undefined = offered.find((app) => app.id === open);
  if (!offered.length) return null;
  return <>
    {offered.map((app) => <button key={app.id} type="button" className={`ow-panel-button ${open === app.id ? "open" : ""}`} aria-label={appName(app)} title={appName(app)}
      aria-pressed={open === app.id} aria-controls={open === app.id ? `ow-panel-${app.id}` : undefined}
      onClick={() => openPanel(open === app.id ? undefined : app.id, current)}><ProductIcon kind={app.id} size={24}/></button>)}
    {shown?.panel && <aside id={`ow-panel-${shown.id}`} className="ow-panel" aria-label={appName(shown)}>
      <header className="ow-panel-head">
        <ProductIcon kind={shown.id} size={24}/><h2>{appName(shown)}</h2>
        <button type="button" className="ow-panel-close" aria-label={t("workspace.close")} title={t("workspace.close")} onClick={() => openPanel(undefined)}><X size={20}/></button>
      </header>
      <div className="ow-panel-body">
        <Suspense fallback={null}><shown.panel current={current} onClose={() => openPanel(undefined)}/></Suspense>
      </div>
    </aside>}
  </>;
}
