import { useT } from "@open-workspace/client-core/i18n";
import { Popover } from "@open-workspace/client-core/shell";
import { EllipsisVertical, Link } from "@open-workspace/client-core/ui/icons";

export function EvidenceMenu({ testId, onClick }: { testId: string; onClick(): void }) {
  const t = useT();
  return <Popover className="mr-evidence-menu" label={t("meet.recording.moreActions")} icon={<EllipsisVertical size={20}/>}>
    <button type="button" data-testid={testId} onClick={onClick}><Link size={18}/>{t("meet.evidence.useAsEvidence")}</button>
  </Popover>;
}
