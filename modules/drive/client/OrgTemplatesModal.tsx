import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useEffect, useState } from "react";
import type { CreationPolicy, OrgTemplateSummary } from "@open-workspace/core/document-management";
import { describe } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Modal, ProductIcon } from "@open-workspace/client-core/shell";
import { markFreshFile } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";

export function OrgTemplatesModal({
  parentId, creationPolicy, onCreated, onClose,
}: {
  parentId: string | null;
  creationPolicy?: CreationPolicy;
  onCreated: (file: WorkspaceFile) => void;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [templates, setTemplates] = useState<OrgTemplateSummary[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    callCapability<OrgTemplateSummary[]>("office.template.org.list", {})
      .then((list) => { if (active) setTemplates(list); })
      .catch((err) => { if (active) setError(t(errorText(err))); });
    return () => { active = false; };
  }, [t]);

  async function useTemplate(tpl: OrgTemplateSummary) {
    setBusy(true);
    setError("");
    try {
      const file = await callCapability<WorkspaceFile>("office.template.org.use", {
        id: tpl.id,
        ...(parentId ? { folder: parentId } : {}),
      });
      markFreshFile(file.id);
      onCreated(file);
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  return <Modal className="dr-details" labelledBy="dr-org-templates-title" onClose={onClose}>
    <h2 id="dr-org-templates-title">{t("drive.orgTemplates.title")}</h2>
    {error && <p className="dr-labels-error" role="alert">{error}</p>}
    {!templates ? !error && <LoadingBar placement="list" label={t("drive.orgTemplates.loading")}/>
      : templates.length === 0 ? <p className="dr-labels-empty">{t("drive.orgTemplates.empty")}</p>
        : <ul className="dr-org-templates-list">
          {templates.map((tpl) => {
            const disabledReason = creationPolicy
              ? (!creationPolicy.allowFileCreation ? creationPolicy.reason : creationPolicy.disabledKinds[tpl.kind])
              : undefined;
            return <li key={tpl.id} className="dr-org-template-row">
              <div className="dr-org-template-info">
                <ProductIcon kind={tpl.kind} size={20}/>
                <div>
                  <strong><UserText>{tpl.title}</UserText></strong>
                  <div className="dr-labels-empty">{describe(tpl.kind, locale).label} · <UserText>{tpl.category}</UserText>
                    {tpl.scope && <> · <UserText>{tpl.departmentName ?? t(`workspace.templates.scope.${tpl.scope}`)}</UserText></>}
                    {tpl.description && <> — <UserText>{tpl.description}</UserText></>}</div>
                </div>
              </div>
              <button type="button" className="primary" disabled={busy || Boolean(disabledReason)} title={disabledReason}
                onClick={() => void useTemplate(tpl)}>
                {t("drive.orgTemplates.use")}
              </button>
            </li>;
          })}
        </ul>}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("drive.close")}</button></div>
  </Modal>;
}
