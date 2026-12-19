import { useEffect, useState } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import ImportWizard, { type ImportTargetMember } from "@open-workspace/client-core/export-import";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import type { Member } from "@open-workspace/core/organization";

/*
 * Security › Data import (BP53): organization administrators run dry-run previews and queued imports
 * from Google Takeout, Feishu, DingTalk, or generic export files on behalf of any active non-guest member,
 * with full audit trail visibility in Admin › Reporting › Audit and investigation.
 */

export default function DataImport() {
  const t = useT();
  const [members, setMembers] = useState<ImportTargetMember[]>();

  useEffect(() => {
    let active = true;
    capability<Member[]>("organization.member.list", {})
      .then((list) => {
        if (!active) return;
        setMembers(
          list
            .filter((member) => member.state === "active" && member.role !== "guest")
            .map((member) => ({
              id: member.userId,
              name: member.name,
              ...(member.email ? { email: member.email } : {}),
            })),
        );
      })
      .catch(() => {
        if (active) setMembers([]);
      });
    return () => { active = false; };
  }, []);

  return <>
    <h1>{t("admin.dataImport.title")}</h1>
    <p className="ad-lead">{t("admin.dataImport.lead")}</p>
    <div className="ad-actions">
      <a className="ad-button" href="#/admin/p/console.audit">
        {t("admin.dataImport.viewAudit")}
      </a>
    </div>
    {members ? <ImportWizard mode="admin" members={members} /> : <LoadingBar label={t("admin.loading")}/>}
  </>;
}
