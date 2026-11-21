import { lazy, Suspense, type ReactNode } from "react";
import { Modal } from "../shell";

/** A modal dialog with a title; the dialogs of Drive and of the product home pages share it. */
export function Dialog({ title, className, onClose, children }: {
  title: string; className?: string; onClose: () => void; children: ReactNode;
}) {
  return <Modal className={className} labelledBy="ph-dialog-title" onClose={onClose}>
    <h2 id="ph-dialog-title">{title}</h2>
    {children}
  </Modal>;
}

// Settings and help only need their code once someone opens them.
const Settings = lazy(() => import("./preference-dialogs").then(({ SettingsDialog }) => ({ default: SettingsDialog })));
const Help = lazy(() => import("./preference-dialogs").then(({ HelpDialog }) => ({ default: HelpDialog })));

export function SettingsDialog(props: { onClose: () => void }) {
  return <Suspense fallback={null}><Settings {...props}/></Suspense>;
}

export function HelpDialog(props: { onClose: () => void }) {
  return <Suspense fallback={null}><Help {...props}/></Suspense>;
}
