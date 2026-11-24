import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { groupMembersVisibilities, joinPolicies, type GroupMembersVisibility, type JoinPolicy, type Organization } from "@open-workspace/core/organization";
import { capability, Failure, Heading, useAnswer, useDate, useReader, useRefusal } from "./shared";

/**
 * Account › Account settings: the organization's name, who may join it without being invited, and who sees a group's
 * members on its card (PE2, PEO-009). Letting in
 * everyone the deployment admits is the deployment administrators' choice; the others see it and cannot pick it.
 */
export default function Account() {
  const t = useT();
  const date = useDate();
  const reader = useReader();
  const refusal = useRefusal();
  const organization = useAnswer<Organization>("organization.organization.get");
  const [name, setName] = useState("");
  const [policy, setPolicy] = useState<JoinPolicy>("invitation");
  const [groupMembers, setGroupMembers] = useState<GroupMembersVisibility>("organization");
  const [failure, setFailure] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!organization.answer) return;
    setName(organization.answer.name);
    setPolicy(organization.answer.joinPolicy);
    setGroupMembers(organization.answer.groupMembers ?? "organization");
  }, [organization.answer]);
  const changed = organization.answer && (name.trim() !== organization.answer.name || policy !== organization.answer.joinPolicy
    || groupMembers !== (organization.answer.groupMembers ?? "organization"));

  return <>
    <Heading title={t("organization.account.title")} lead={t("organization.account.lead")}/>
    <Failure text={organization.failure}/>
    {organization.answer && <form className="og-card" onSubmit={(event) => {
      event.preventDefault();
      setFailure(""); setSaved(false);
      const current = organization.answer!;
      capability<Organization>("organization.organization.update", {
        ...(name.trim() !== current.name ? { name: name.trim() } : {}), ...(policy !== current.joinPolicy ? { joinPolicy: policy } : {}),
        ...(groupMembers !== (current.groupMembers ?? "organization") ? { groupMembers } : {}),
      }).then(() => { setSaved(true); organization.reload(); }).catch((error: unknown) => setFailure(refusal(error)));
    }}>
      <div className="ad-setting">
        <div className="ad-setting-head"><h3>{t("organization.account.name")}</h3><p>{t("organization.account.nameLead")}</p></div>
        <div className="ad-setting-body">
          <input className="ad-input" aria-label={t("organization.account.name")} value={name} disabled={!reader.administers} maxLength={200}
            onChange={(event) => setName(event.target.value)} required/>
          <p className="ad-hint">{t("organization.account.created", { date: date(organization.answer.createdAt) })}</p>
        </div>
      </div>
      <div className="ad-setting">
        <div className="ad-setting-head"><h3>{t("organization.account.joining")}</h3><p>{t("organization.account.joiningLead")}</p></div>
        <fieldset className="ad-setting-body og-choices" disabled={!reader.administers}>
          <legend className="og-hidden">{t("organization.account.joining")}</legend>
          {joinPolicies.map((each) => <label key={each} className="og-choice">
            <input type="radio" name="join" value={each} checked={policy === each} disabled={each === "anyone" && !reader.deployment}
              onChange={() => setPolicy(each)}/>
            <span><strong>{t(`organization.join.${each}`)}</strong><small>{t(`organization.join.${each}.lead`)}</small></span>
          </label>)}
        </fieldset>
      </div>
      <div className="ad-setting">
        <div className="ad-setting-head"><h3>{t("organization.account.groupMembers")}</h3><p>{t("organization.account.groupMembersLead")}</p></div>
        <fieldset className="ad-setting-body og-choices" disabled={!reader.administers}>
          <legend className="og-hidden">{t("organization.account.groupMembers")}</legend>
          {groupMembersVisibilities.map((each) => <label key={each} className="og-choice">
            <input type="radio" name="groupMembers" value={each} checked={groupMembers === each} onChange={() => setGroupMembers(each)}/>
            <span><strong>{t(`organization.groupMembers.${each}`)}</strong><small>{t(`organization.groupMembers.${each}.lead`)}</small></span>
          </label>)}
        </fieldset>
      </div>
      {reader.administers && <div className="og-form-actions">
        <Failure text={failure}/>
        {saved && !changed && <span className="ad-hint" role="status">{t("organization.saved")}</span>}
        <button className="ad-button primary" disabled={!changed || !name.trim()}>{t("organization.save")}</button>
      </div>}
    </form>}
  </>;
}
