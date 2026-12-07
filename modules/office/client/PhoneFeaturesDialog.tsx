import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import "./settings.css";

// Keep the explanation beside the editor registrations. Sheets has a mobile history plugin of its own.
const documents = ["references", "contents", "fields", "history"];
const unavailable: Record<string, string[]> = {
  sheet: ["notes", "pivotCharts", "slicers"],
  doc: documents,
  smartdoc: documents,
  slide: ["history"],
  base: ["comments", "history"],
  board: ["ink", "latex", "history"],
};

export function PhoneFeaturesDialog({ file, onClose }: EditorDialogProps) {
  const t = useT();
  return <Dialog className="office-phone-features" title={t("office.phoneFeatures.title")} onClose={onClose}>
    <p id="phone-features-reason">{t("office.phoneFeatures.reason")}</p>
    <ul className="office-phone-list" aria-describedby="phone-features-reason">
      {unavailable[file.kind]?.map((feature) =>
        <li key={feature} aria-disabled="true">{t(`office.phoneFeatures.${feature}`)}</li>)}
    </ul>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Dialog>;
}
