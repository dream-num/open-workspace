import { lazy, Suspense, useId, type ReactNode, type RefObject } from "react";
import { LoadingBar } from "../ui/LoadingBar";
import { X } from "../ui/icons";
import { useT } from "../i18n";
import { Modal } from "../shell";

/** A modal dialog with a title; the dialogs of Drive and of the product home pages share it. */
export function Dialog({ title, className, focus, onClose, children }: {
  title: string; className?: string; focus?: RefObject<HTMLElement | null>; onClose: () => void; children: ReactNode;
}) {
  return <Modal className={className} labelledBy="ph-dialog-title" focus={focus} onClose={onClose}>
    <h2 id="ph-dialog-title">{title}</h2>
    {children}
  </Modal>;
}

// Settings and help only need their code once someone opens them.
const Settings = lazy(() => import("./preference-dialogs").then(({ SettingsDialog }) => ({ default: SettingsDialog })));
const Help = lazy(() => import("./preference-dialogs").then(({ HelpDialog }) => ({ default: HelpDialog })));

export function SettingsDialog(props: { onClose: () => void }) {
  return <Suspense fallback={<LoadingBar placement="dialog"/>}><Settings {...props}/></Suspense>;
}

export function HelpDialog(props: { onClose: () => void }) {
  return <Suspense fallback={<LoadingBar placement="dialog"/>}><Help {...props}/></Suspense>;
}

/** On a phone the navigation is a modal surface, with the same focus and dismissal rules as other dialogs. */
export function PhoneDrawer({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const t = useT();
  const title = useId();
  if (!open) return null;
  return <Modal className="phone-drawer" labelledBy={title} onClose={onClose}>
    <div className="phone-drawer-head"><strong id={title}>{t("workspace.mainMenu")}</strong>
      <button type="button" aria-label={t("workspace.close")} onClick={onClose}><X size={24}/></button>
    </div>
    {children}
  </Modal>;
}
