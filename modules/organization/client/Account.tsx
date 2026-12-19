import { useEffect, useState } from "react";
import { Avatar } from "@open-workspace/client-core/AccountMenu";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import {
  MAX_SEAT_LIMIT, MAX_SEAT_WARNING_PERCENT, MIN_SEAT_LIMIT, MIN_SEAT_WARNING_PERCENT,
  seatEnforcements, type SeatEnforcement, type SeatOverview,
} from "@open-workspace/core/directory-admin";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { groupMembersVisibilities, joinPolicies, type GroupMembersVisibility, type JoinPolicy, type Member, type Organization } from "@open-workspace/core/organization";
import { capability, Failure, HeadsDialog, Heading, useAnswer, useDate, useReader, useRefusal } from "./shared";

/**
 * Account › Account settings: the organization's name, who may join it without being invited, and who sees a group's
 * members on its card (PE2, PEO-009). Letting in
 * everyone the deployment admits is the deployment administrators' choice; the others see it and cannot pick it.
 */
export default function Account() {
  const t = useT();
  const date = useDate();
  const reader = useReader(adminPrivilegeIds.organizationDirectoryManage);
  const refusal = useRefusal();
  const organization = useAnswer<Organization>("organization.organization.get");
  const seats = useAnswer<SeatOverview>("organization.seats.get");
  const [name, setName] = useState("");
  const [policy, setPolicy] = useState<JoinPolicy>("invitation");
  const [groupMembers, setGroupMembers] = useState<GroupMembersVisibility>("organization");
  const [failure, setFailure] = useState("");
  const [saved, setSaved] = useState(false);
  const [seatLimit, setSeatLimit] = useState(300);
  const [seatEnforcement, setSeatEnforcement] = useState<SeatEnforcement>("hard");
  const [seatWarning, setSeatWarning] = useState(80);
  const [seatBusy, setSeatBusy] = useState(false);
  const [seatFailure, setSeatFailure] = useState("");
  const [seatSaved, setSeatSaved] = useState(false);
  useEffect(() => {
    if (!organization.answer) return;
    setName(organization.answer.name);
    setPolicy(organization.answer.joinPolicy);
    setGroupMembers(organization.answer.groupMembers ?? "organization");
  }, [organization.answer]);
  useEffect(() => {
    if (!seats.answer) return;
    setSeatLimit(seats.answer.limit);
    setSeatEnforcement(seats.answer.enforcement);
    setSeatWarning(seats.answer.warningPercent);
  }, [seats.answer]);
  const seatChanged = seats.answer && (seatLimit !== seats.answer.limit || seatEnforcement !== seats.answer.enforcement || seatWarning !== seats.answer.warningPercent);
  const changed = organization.answer && (name.trim() !== organization.answer.name || policy !== organization.answer.joinPolicy
    || groupMembers !== (organization.answer.groupMembers ?? "organization"));

  return <>
    <Heading title={t("organization.account.title")} lead={t("organization.account.lead")}/>
    <Failure text={organization.failure}/>
    {!organization.answer && !organization.failure && <LoadingBar/>}
    {organization.answer && <form className="og-card" onSubmit={(event) => {
      event.preventDefault();
      setFailure(""); setSaved(false);
      const current = organization.answer!;
      capability<Organization>("organization.organization.update", {
        ...(name.trim() !== current.name ? { name: name.trim() } : {}), ...(policy !== current.joinPolicy ? { joinPolicy: policy } : {}),
        ...(groupMembers !== (current.groupMembers ?? "organization") ? { groupMembers } : {}),
      }).then(() => { setSaved(true); organization.reload(); }).catch((error: unknown) => setFailure(refusal(error)));
    }}>
      <div className="ad-settings-group">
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
      </div>
      {reader.administers && <div className="og-form-actions">
        <Failure text={failure}/>
        {saved && !changed && <span className="ad-hint" role="status">{t("organization.saved")}</span>}
        <button className="ad-button primary" disabled={!changed || !name.trim()}>{t("organization.save")}</button>
      </div>}
    </form>}

    {organization.answer?.headIds && <BusinessHeads ids={organization.answer.headIds} onSaved={organization.reload}/>}

    {(organization.answer || organization.failure) && !seats.answer && !seats.failure && <LoadingBar/>}
    {seats.answer && <section className="og-section" aria-labelledby="og-seats-heading">
      <h2 id="og-seats-heading">{t("organization.seats.title")}</h2>
      <p className="ad-hint">{t("organization.seats.lead")}</p>
      <div className="og-card og-seat-summary">
        <div className="og-seat-bar-head">
          <strong>{t("organization.seats.usage", { active: seats.answer.activeSeats, limit: seats.answer.limit, percent: seats.answer.utilizationPercent })}</strong>
          <span className={`ad-status og-seat-${seats.answer.status}`}>{t(`organization.seats.status.${seats.answer.status}`)}</span>
        </div>
        <div className="og-seat-meter" role="progressbar" aria-valuenow={seats.answer.utilizationPercent} aria-valuemin={0} aria-valuemax={100}>
          <div className={`og-seat-fill og-seat-${seats.answer.status}`} style={{ width: `${Math.min(100, seats.answer.utilizationPercent)}%` }}/>
        </div>
        <div className="og-seat-stats">
          <span>{t("organization.seats.available", { count: seats.answer.availableSeats })}</span>
          <span>{t("organization.seats.suspended", { count: seats.answer.suspendedMembers })}</span>
          <span>{t("organization.seats.guests", { count: seats.answer.guests })}</span>
          <span>{t("organization.seats.pending", { count: seats.answer.pendingSeatInvitations })}</span>
        </div>
      </div>

      <form className="og-card" onSubmit={(event) => {
        event.preventDefault();
        setSeatBusy(true);
        setSeatFailure("");
        setSeatSaved(false);
        capability<SeatOverview>("organization.seats.update", {
          limit: seatLimit,
          enforcement: seatEnforcement,
          warningPercent: seatWarning,
        }).then(() => {
          setSeatSaved(true);
          seats.reload();
        }).catch((error: unknown) => setSeatFailure(refusal(error))).finally(() => setSeatBusy(false));
      }}>
        <div className="ad-settings-group">
        <div className="ad-setting">
          <div className="ad-setting-head">
            <h3>{t("organization.seats.limitLabel")}</h3>
            <p>{t("organization.seats.limitLead")}</p>
          </div>
          <div className="ad-setting-body">
            <input type="number" className="ad-input" aria-label={t("organization.seats.limitLabel")}
              min={MIN_SEAT_LIMIT} max={MAX_SEAT_LIMIT} value={seatLimit} disabled={!reader.administers || seatBusy}
              onChange={(event) => setSeatLimit(Number(event.target.value))} required/>
          </div>
        </div>
        <div className="ad-setting">
          <div className="ad-setting-head">
            <h3>{t("organization.seats.enforcementLabel")}</h3>
            <p>{t("organization.seats.enforcementLead")}</p>
          </div>
          <fieldset className="ad-setting-body og-choices" disabled={!reader.administers || seatBusy}>
            <legend className="og-hidden">{t("organization.seats.enforcementLabel")}</legend>
            {seatEnforcements.map((mode) => (
              <label key={mode} className="og-choice">
                <input type="radio" name="seat-enforcement" value={mode} checked={seatEnforcement === mode} onChange={() => setSeatEnforcement(mode)}/>
                <span>
                  <strong>{t(`organization.seats.enforcement.${mode}`)}</strong>
                  <small>{t(`organization.seats.enforcement.${mode}.lead`)}</small>
                </span>
              </label>
            ))}
          </fieldset>
        </div>
        <div className="ad-setting">
          <div className="ad-setting-head">
            <h3>{t("organization.seats.warningLabel")}</h3>
            <p>{t("organization.seats.warningLead")}</p>
          </div>
          <div className="ad-setting-body">
            <input type="number" className="ad-input" aria-label={t("organization.seats.warningLabel")}
              min={MIN_SEAT_WARNING_PERCENT} max={MAX_SEAT_WARNING_PERCENT} value={seatWarning} disabled={!reader.administers || seatBusy}
              onChange={(event) => setSeatWarning(Number(event.target.value))} required/>
          </div>
        </div>
        </div>
        {reader.administers && <div className="og-form-actions">
          <Failure text={seatFailure}/>
          {seatSaved && !seatChanged && <span className="ad-hint" role="status">{t("organization.saved")}</span>}
          <button type="submit" className="ad-button primary" disabled={!seatChanged || seatBusy}>{t("organization.seats.save")}</button>
        </div>}
      </form>
    </section>}
  </>;
}

function BusinessHeads({ ids, onSaved }: { ids: string[]; onSaved: () => void }) {
  const t = useT();
  const { answer: members, failure } = useAnswer<Member[]>("organization.member.list");
  const [editing, setEditing] = useState(false);
  const people = new Map(members?.map(member => [member.userId, member]));
  return <section className="og-section" aria-labelledby="og-business-heads">
    <h2 id="og-business-heads">{t("organization.account.heads")}</h2>
    <p className="ad-hint">{t("organization.account.headsLead")}</p>
    <Failure text={failure}/>
    {!members && !failure && <LoadingBar/>}
    {members && <div className="og-card ad-setting og-business-heads">
      <div className="ad-setting-head">{ids.length ? <ul className="og-dept-heads">
        {ids.map(id => {
          const person = people.get(id);
          return <li key={id} className="og-dept-head-chip">
            <Avatar user={{ id, name: person?.name ?? id, picture: person?.picture }} size={24}/>
            <bdi>{person?.name ?? id}</bdi>
          </li>;
        })}
      </ul> : t("organization.account.noHeads")}</div>
      <button type="button" className="ad-button" onClick={() => setEditing(true)}>{t("organization.departments.manageHeads")}</button>
    </div>}
    {editing && members && <HeadsDialog title={t("organization.account.heads")} lead={t("organization.account.headsLead")}
      headIds={ids} members={members} onClose={() => setEditing(false)} save={async headIds => {
        await capability("organization.organization.update", { headIds, expectedHeadIds: ids });
        onSaved();
      }}/>}
  </section>;
}
