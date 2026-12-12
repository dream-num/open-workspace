import { useEffect, useMemo, useState } from "react";
import { OWN_ACCOUNTS } from "@open-workspace/core/accounts";
import { useSession } from "@open-workspace/client-core/account";
import { Avatar } from "@open-workspace/client-core/AccountMenu";
import { useT } from "@open-workspace/client-core/i18n";
import { provideAdminSurface } from "@open-workspace/client-core/surface";
import { forgetCards } from "@open-workspace/client-core/people/directory";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { MailPlus, PenLine, UserMinus } from "@open-workspace/client-core/ui/icons";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import { peopleCapabilities } from "@open-workspace/core/people";
import type { DirectoryAttributeDefinition, DirectoryAttributeValue, SeatOverview } from "@open-workspace/core/directory-admin";
import { workspaceRoles, type Invitation, type Member, type WorkspaceRole } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useDate, useReader, useRefusal, useRoleName } from "./shared";
import { FormerMembersPanel, OffboardDialog } from "./FormerMembers";

/**
 * Directory › Users: the organization's members, with their role and whether they are active, and the addresses
 * invited who have not signed in yet. Administrators invite, change roles, suspend and remove; owners alone make
 * owners. Everyone else in the organization sees the list.
 */
export default function Users() {
  const t = useT();
  const date = useDate();
  const roleName = useRoleName();
  const reader = useReader();
  const refusal = useRefusal();
  const members = useAnswer<Member[]>("organization.member.list");
  const departments = useAnswer<{ departments: Department[] }>("organization.department.list");
  const seats = useAnswer<SeatOverview>("organization.seats.get");
  const customAttrs = useAnswer<DirectoryAttributeDefinition[]>("organization.directory.attribute.list");
  const invitations = useAnswer<Invitation[]>(reader.administers ? "organization.invitation.list" : undefined);
  const [inviting, setInviting] = useState(false);
  const [tab, setTab] = useState<"active" | "former">("active");
  const [formerCount, setFormerCount] = useState<number>();
  const [offboarding, setOffboarding] = useState<Member>();
  const [removing, setRemoving] = useState<Member>();
  const [reading, setReading] = useState<Member>();
  const [profiling, setProfiling] = useState<Member>();
  const [assigningManager, setAssigningManager] = useState<Member>();
  const [managerFilter, setManagerFilter] = useState<"all" | "no_manager">("all");
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!reader.administers) return;
    let active = true;
    capability<{ total: number }>("organization.member.former.list", { limit: 1 })
      .then((res) => { if (active) setFormerCount(res.total); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [reader.administers]);
  const activeDepartments = useMemo(
    () => (departments.answer?.departments ?? []).filter((d) => d.state === "active"),
    [departments.answer],
  );
  const departmentPaths = useMemo(
    () => new Map(activeDepartments.map((d) => [d.id, d.displayPath ?? `/${d.name}`])),
    [activeDepartments],
  );
  const membersById = useMemo(
    () => new Map((members.answer ?? []).map((m) => [m.userId, m])),
    [members.answer],
  );
  const noManagerMembers = useMemo(
    () => (members.answer ?? []).filter((m) => m.state === "active" && m.role !== "guest" && !m.managerId),
    [members.answer],
  );
  const visibleMembers = useMemo(
    () => managerFilter === "no_manager" ? noManagerMembers : (members.answer ?? []),
    [managerFilter, noManagerMembers, members.answer],
  );
  const usersHref = "#/admin/p/organization.users";
  useEffect(() => provideAdminSurface({
    app: "admin",
    page: usersHref.slice("#/admin/p/".length),
    ...(profiling ? { selectedUserId: profiling.userId } : reading ? { selectedUserId: reading.userId } : removing ? { selectedUserId: removing.userId } : {}),
  }, usersHref, "editor"), [profiling, reading, removing]);
  // A link shown once: an invitation's, or a recovery link for a member who lost their way in (K7).
  const [shown, setShown] = useState<{ title: string; lead: string; link: string }>();
  const own = Boolean(useSession()?.methods.some((method) => method.id === OWN_ACCOUNTS));
  const recover = (member: Member) => {
    setFailure("");
    capability<{ link: string }>("identity.account.recoverylink", { userId: member.userId })
      .then(({ link }) => setShown({ title: t("organization.users.recoveryTitle", { name: member.name }), lead: t("organization.users.recoveryLead"), link }))
      .catch((error: unknown) => setFailure(refusal(error)));
  };
  const pending = invitations.answer ?? [];
  // Owners make owners; an administrator offers the roles below it.
  const offered = workspaceRoles.filter((role) => reader.owner || role !== "owner");

  const change = (member: Member, change: { role?: WorkspaceRole; state?: "active" | "suspended" }) => {
    setFailure("");
    capability<Member>("organization.member.update", { userId: member.userId, ...change })
      .then(members.reload).catch((error: unknown) => setFailure(refusal(error)));
  };
  const revoke = (invitation: Invitation) => {
    setFailure("");
    capability<{ revoked: string }>("organization.invitation.revoke", { id: invitation.id })
      .then(invitations.reload).catch((error: unknown) => setFailure(refusal(error)));
  };

  return <>
    <Heading title={t("organization.users.title")} lead={t("organization.users.lead")}>
      {reader.administers && <>
        <a href="#/admin/p/organization.csvImport" className="ad-button">{t("organization.csv.title")}</a>
        <button type="button" className="ad-button primary" onClick={() => setInviting(true)}><MailPlus size={18}/>{t("organization.users.invite")}</button>
      </>}
    </Heading>
    <Failure text={members.failure || failure}/>
    {reader.administers && <div className="og-tabs" role="tablist" aria-label={t("organization.users.viewTabs")}>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "active"}
        className={`ad-button${tab === "active" ? " primary" : ""}`}
        onClick={() => setTab("active")}>
        {t("organization.users.tabActive", { count: members.answer?.length ?? 0 })}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "former"}
        className={`ad-button${tab === "former" ? " primary" : ""}`}
        onClick={() => setTab("former")}>
        {formerCount !== undefined
          ? t("organization.users.tabFormerCount", { count: formerCount })
          : t("organization.former.title")}
      </button>
    </div>}
    {tab === "former" && reader.administers ? <FormerMembersPanel
      onCountChange={setFormerCount}
      onRestored={() => {
        members.reload();
        seats.reload();
      }}
    /> : <>
    {seats.answer && <div className="og-seat-banner" role="region" aria-label={t("organization.seats.title")}>
      <div className="og-seat-bar-head">
        <span>{t("organization.seats.usage", { active: seats.answer.activeSeats, limit: seats.answer.limit, percent: seats.answer.utilizationPercent })}</span>
        <span className={`ad-status og-seat-${seats.answer.status}`}>{t(`organization.seats.status.${seats.answer.status}`)}</span>
        {reader.administers && <a href="#/admin/p/organization.account" className="ad-button">{t("organization.seats.manage")}</a>}
      </div>
    </div>}
    {!members.answer && !members.failure && <p className="ad-message" role="status">{t("organization.loading")}</p>}
    {members.answer && <div className="og-inline" role="group" aria-label={t("organization.users.filterByManager")}>
      <button type="button" className={`ad-button${managerFilter === "all" ? " primary" : ""}`} onClick={() => setManagerFilter("all")}>
        {t("organization.users.filterAll", { count: members.answer.length })}
      </button>
      <button type="button" className={`ad-button${managerFilter === "no_manager" ? " primary" : ""}`} onClick={() => setManagerFilter("no_manager")}>
        {t("organization.users.filterNoManager", { count: noManagerMembers.length })}
      </button>
    </div>}
    {members.answer && (visibleMembers.length === 0
      ? <p className="ad-message">{t("organization.users.noneMatching")}</p>
      : <div className="og-table-wrap"><table className="ad-table ad-records og-table og-users-table" aria-label={t("organization.users.title")}>
      <thead><tr>
        <th>{t("organization.name")}</th><th>{t("organization.email")}</th><th>{t("organization.role")}</th>
        <th>{t("organization.departments.manager")}</th>
        <th>{t("organization.status")}</th><th>{t("organization.joined")}</th>{reader.administers && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
      </tr></thead>
      <tbody>{visibleMembers.map((member) => {
        const self = member.userId === reader.id;
        // An administrator leaves owners to the owners.
        const locked = !reader.owner && member.role === "owner";
        const manager = member.managerId ? membersById.get(member.managerId) : undefined;
        return <tr key={member.userId} className={member.state === "suspended" ? "og-suspended" : undefined}>
          <td className="ad-record-title"><span className="og-person"><Avatar user={{ id: member.userId, name: member.name, picture: member.picture }} size={32}/>
            <span><PersonName id={member.userId} entry={member}/>{self && <em>{t("organization.you")}</em>}
              {member.hiddenFromDirectory && <span className="ad-status og-suspended">{t("organization.users.hiddenBadge")}</span>}
              {member.reading && <small className="og-reading">{member.reading}</small>}</span>
            {(self || reader.administers) && member.state === "active" && <button type="button" className="ad-button og-icon" title={t("organization.users.setReading")}
              aria-label={t("organization.users.readingOf", { name: member.name })} onClick={() => setReading(member)}><PenLine size={16}/></button>}</span></td>
          <td data-label={t("organization.email")}>{member.email ?? "—"}</td>
          <td data-label={t("organization.role")}>{reader.administers && !locked
            ? <select className="ad-input og-select" aria-label={t("organization.roleOf", { name: member.name })} value={member.role}
              onChange={(event) => change(member, { role: event.target.value as WorkspaceRole })}>
              {offered.map((role) => <option key={role} value={role}>{roleName(role)}</option>)}
            </select>
            : roleName(member.role)}</td>
          <td data-label={t("organization.departments.manager")}>
            {manager
              ? <PersonName id={manager.userId} entry={{ name: manager.name }}/>
              : member.role === "guest"
                ? "—"
                : <span className="og-dept-badge">{t("organization.departments.noManager")}</span>}
          </td>
          <td className="ad-record-status"><span className={`ad-status og-${member.state}`}>{t(`organization.state.${member.state}`)}</span></td>
          <td className="og-joined" data-label={t("organization.joined")}>{date(member.joinedAt)}</td>
          {reader.administers && <td className="og-row-actions"><div className="og-users-actions">
            {member.state === "active" && member.role !== "guest" && !locked && (
              <button type="button" className="ad-button" onClick={() => setAssigningManager(member)}>
                {t("organization.users.assignManager")}
              </button>
            )}
            <button type="button" className="ad-button" onClick={() => setProfiling(member)}>{t("organization.users.directoryProfile")}</button>
            {!locked && !self && <>
            <button type="button" className="ad-button" onClick={() => change(member, { state: member.state === "active" ? "suspended" : "active" })}>
              {member.state === "active" ? t("organization.users.suspend") : t("organization.users.reactivate")}</button>
            <button type="button" className="ad-button" onClick={() => setOffboarding(member)}>
              {t("organization.users.markDeparted")}</button>
            {own && <button type="button" className="ad-button" onClick={() => recover(member)}>{t("organization.users.recoveryLink")}</button>}
            <button type="button" className="ad-button og-icon" aria-label={t("organization.users.removeName", { name: member.name })}
              title={t("organization.users.remove")} onClick={() => setRemoving(member)}><UserMinus size={18}/></button>
          </>}</div></td>}
        </tr>;
      })}</tbody>
    </table></div>)}

    {reader.administers && <section className="og-section">
      <h2>{t("organization.invitations.title")}</h2>
      <Failure text={invitations.failure}/>
      {pending.length === 0 ? <p className="ad-message">{t("organization.invitations.none")}</p>
        : <table className="ad-table og-table" aria-label={t("organization.invitations.title")}>
          <thead><tr><th>{t("organization.email")}</th><th>{t("organization.role")}</th>{activeDepartments.length > 0 && <th>{t("organization.departments.primaryDepartment")}</th>}<th>{t("organization.invitations.sent")}</th>
            <th>{t("organization.invitations.ends")}</th><th><span className="og-hidden">{t("organization.actions")}</span></th></tr></thead>
          <tbody>{pending.map((invitation) => <tr key={invitation.id}>
            <td>{invitation.email}</td><td>{roleName(invitation.role)}</td>
            {activeDepartments.length > 0 && <td>{invitation.primaryDepartmentId ? (departmentPaths.get(invitation.primaryDepartmentId) ?? invitation.primaryDepartmentId) : "—"}</td>}
            <td>{date(invitation.createdAt)}</td><td>{date(invitation.expiresAt)}</td>
            <td className="og-row-actions"><button type="button" className="ad-button" onClick={() => revoke(invitation)}>{t("organization.invitations.revoke")}</button></td>
          </tr>)}</tbody>
        </table>}
    </section>}
    </>}

    {inviting && <Invite roles={offered} departments={activeDepartments} own={own} onClose={() => setInviting(false)} onDone={(link) => {
      invitations.reload();
      if (link) setShown({ title: t("organization.users.inviteLinkTitle"), lead: t("organization.users.inviteLinkLead"), link });
    }}/>}
    {shown && <FormDialog title={shown.title} action={t("organization.users.done")} onClose={() => setShown(undefined)} onSubmit={async () => undefined}>
      <p>{shown.lead}</p>
      <label className="og-field">{t("organization.users.link")}
        <input readOnly value={shown.link} onFocus={(event) => event.target.select()}/></label>
      <button type="button" className="text-button" onClick={() => void navigator.clipboard?.writeText(shown.link)}>{t("organization.users.copyLink")}</button>
    </FormDialog>}
    {reading && <Reading member={reading} self={reading.userId === reader.id} onClose={() => setReading(undefined)} onDone={() => { forgetCards(); members.reload(); }}/>}
    {assigningManager && <AssignManagerDialog member={assigningManager} members={members.answer ?? []} onClose={() => setAssigningManager(undefined)} onDone={() => { forgetCards(); members.reload(); }}/>}
    {profiling && <DirectoryProfileDialog member={profiling} attributes={customAttrs.answer ?? []} onClose={() => setProfiling(undefined)} onDone={() => { forgetCards(); members.reload(); }}/>}
    {offboarding && <OffboardDialog member={offboarding} onClose={() => setOffboarding(undefined)} onDone={() => {
      setOffboarding(undefined);
      members.reload();
      seats.reload();
      setFormerCount((prev) => (prev ?? 0) + 1);
    }}/>}
    {removing && <Remove member={removing} members={members.answer ?? []} onClose={() => setRemoving(undefined)} onDone={() => { members.reload(); seats.reload(); }}/>}
  </>;
}

function AssignManagerDialog({ member, members, onClose, onDone }: { member: Member; members: readonly Member[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [managerId, setManagerId] = useState(member.managerId ?? "");
  const candidates = members.filter((entry) =>
    entry.userId !== member.userId && ((entry.state === "active" && entry.role !== "guest") || entry.userId === member.managerId),
  );
  return <FormDialog
    title={t("organization.users.assignManagerOf", { name: member.name })}
    action={t("organization.save")}
    onClose={onClose}
    onSubmit={() => capability(departmentCapabilities.updateMemberProfile.id, {
      userId: member.userId,
      managerId: managerId || null,
    }).then(onDone)}>
    <label className="og-field">
      {t("organization.departments.manager")}
      <select value={managerId} onChange={(event) => setManagerId(event.target.value)} autoFocus>
        <option value="">{t("organization.departments.noManager")}</option>
        {candidates.map((candidate) => (
          <option key={candidate.userId} value={candidate.userId}>
            {candidate.name}{candidate.email ? ` (${candidate.email})` : ""}
          </option>
        ))}
      </select>
    </label>
  </FormDialog>;
}

function Invite({ roles, departments, own, onClose, onDone }: { roles: readonly WorkspaceRole[]; departments: readonly Department[]; own: boolean; onClose: () => void; onDone: (link?: string) => void }) {
  const t = useT();
  const roleName = useRoleName();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("member");
  const [primaryDepartmentId, setPrimaryDepartmentId] = useState("");
  // With accounts of the workspace's own the invited person makes their account from a link; without mail, it is shared by hand.
  const [link, setLink] = useState(own);
  const needsDepartment = role !== "guest" && departments.length > 0;
  return <FormDialog title={t("organization.users.invite")} action={link ? t("organization.users.createLink") : t("organization.users.send")} disabled={!email.trim() || (needsDepartment && !primaryDepartmentId)} onClose={onClose}
    onSubmit={() => capability<{ link?: string }>("organization.invitation.create", {
      email: email.trim(),
      role,
      ...(needsDepartment && primaryDepartmentId ? { primaryDepartmentId } : {}),
      ...(link ? { link: true } : {}),
    }).then((answer) => onDone(answer.link))}>
    <p>{t("organization.users.inviteLead")}</p>
    <label className="og-field">{t("organization.email")}
      <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoFocus required/></label>
    <label className="og-field">{t("organization.role")}
      <select value={role} onChange={(event) => {
        const nextRole = event.target.value as WorkspaceRole;
        setRole(nextRole);
        if (nextRole === "guest") setPrimaryDepartmentId("");
      }}>
        {roles.map((each) => <option key={each} value={each}>{roleName(each)}</option>)}
      </select></label>
    {needsDepartment && <label className="og-field">{t("organization.departments.primaryDepartment")}
      <select value={primaryDepartmentId} onChange={(event) => setPrimaryDepartmentId(event.target.value)} required>
        <option value="" disabled>{t("organization.users.chooseDepartment")}</option>
        {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.displayPath ?? `/${dept.name}`}</option>)}
      </select></label>}
    {own && <label className="og-check"><input type="checkbox" checked={link} onChange={(event) => setLink(event.target.checked)}/>{t("organization.users.inviteByLink")}</label>}
  </FormDialog>;
}

/** How a member's name is read: pinyin, kana or a romanization, so the directory finds them by it (PE1, PAT-09). */
function Reading({ member, self, onClose, onDone }: { member: Member; self: boolean; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [value, setValue] = useState(member.reading ?? "");
  return <FormDialog title={t("organization.users.readingOf", { name: member.name })} action={t("organization.save")} onClose={onClose}
    onSubmit={() => capability(peopleCapabilities.update.id, { ...(self ? {} : { userId: member.userId }), reading: value.trim() }).then(onDone)}>
    <p>{t("organization.users.readingLead")}</p>
    <label className="og-field">{t("organization.users.reading")}
      <input value={value} maxLength={200} onChange={(event) => setValue(event.target.value)} autoFocus/></label>
  </FormDialog>;
}

/**
 * Removing a member, with Google's "Transfer data" step of deleting a user (ENT-014): everything they own in My Drive,
 * Sites and flows among it, their place as the last manager of a shared drive, and what other modules keep in their
 * name, such as their flows, goes to a successor first, then the membership ends. The
 * handing over is Drive's capability; it runs first, so a refusal leaves the member as they were.
 */
function Remove({ member, members, onClose, onDone }: { member: Member; members: Member[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [transfer, setTransfer] = useState(true);
  const [successor, setSuccessor] = useState("");
  const others = members.filter((candidate) => candidate.userId !== member.userId && candidate.state === "active" && candidate.role !== "guest");
  const [handed, setHanded] = useState<{ files: number; drives: number; kept: number; more: number }>();
  const remove = async () => {
    if (transfer && !handed) {
      const answer = await capability<{ files: unknown[]; drives: unknown[]; kept: unknown[]; more?: unknown[] }>("drive.admin.owner.transfer", { from: member.userId, to: successor });
      setHanded({ files: answer.files.length, drives: answer.drives.length, kept: answer.kept.length, more: answer.more?.length ?? 0 });
    }
    await capability("organization.member.remove", { userId: member.userId });
    onDone();
  };
  return <FormDialog title={t("organization.users.removeTitle", { name: member.name })} action={t("organization.users.remove")} destructive
    disabled={transfer && !successor} onClose={onClose} onSubmit={remove}>
    <p>{t("organization.users.removeLead")}</p>
    <fieldset className="og-transfer">
      <legend>{t("organization.users.transferTitle")}</legend>
      <label className="og-check"><input type="checkbox" checked={transfer} onChange={(event) => setTransfer(event.target.checked)}/>
        {t("organization.users.transferDrive")}</label>
      {transfer && <label className="og-field">{t("organization.users.transferTo")}
        <select aria-label={t("organization.users.transferTo")} value={successor} onChange={(event) => setSuccessor(event.target.value)} required>
          <option value="" disabled>{t("organization.users.transferChoose")}</option>
          {others.map((candidate) => <option key={candidate.userId} value={candidate.userId}>{candidate.name}{candidate.email ? ` (${candidate.email})` : ""}</option>)}
        </select></label>}
      <p className="og-hint">{t("organization.users.transferLead")}</p>
      {handed && <p role="status">{t("organization.users.transferred", { files: handed.files, drives: handed.drives })}
        {handed.more > 0 && ` ${t("organization.users.transferredMore", { count: handed.more })}`}</p>}
    </fieldset>
  </FormDialog>;
}

/** Directory profile editor: phone, location, hide-from-directory toggle and custom attributes (BP38; ORG-BP-002). */
function DirectoryProfileDialog({ member, attributes, onClose, onDone }: {
  member: Member; attributes: DirectoryAttributeDefinition[]; onClose: () => void; onDone: () => void;
}) {
  const t = useT();
  const [phone, setPhone] = useState(member.phone ?? "");
  const [location, setLocation] = useState(member.location ?? "");
  const [hidden, setHidden] = useState(Boolean(member.hiddenFromDirectory));
  const [custom, setCustom] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const attr of attributes) {
      const val = member.customAttributes?.[attr.key];
      out[attr.key] = val === undefined ? "" : String(val);
    }
    return out;
  });

  const submit = async () => {
    const customPayload: Record<string, DirectoryAttributeValue | null> = {};
    for (const attr of attributes) {
      const raw = (custom[attr.key] ?? "").trim();
      if (!raw) {
        if (member.customAttributes && attr.key in member.customAttributes) customPayload[attr.key] = null;
        continue;
      }
      if (attr.valueType === "number") customPayload[attr.key] = Number(raw);
      else if (attr.valueType === "boolean") customPayload[attr.key] = raw === "true";
      else customPayload[attr.key] = raw;
    }
    await capability("organization.directory.profile.update", {
      userId: member.userId,
      phone: phone.trim() || null,
      location: location.trim() || null,
      hiddenFromDirectory: hidden,
      ...(Object.keys(customPayload).length > 0 ? { customAttributes: customPayload } : {}),
    });
    onDone();
  };

  return <FormDialog title={t("organization.users.directoryProfileOf", { name: member.name })} action={t("organization.save")} onClose={onClose} onSubmit={submit}>
    <label className="og-field">{t("organization.dirAdmin.field.phone")}
      <input value={phone} maxLength={60} onChange={(event) => setPhone(event.target.value)}/></label>
    <label className="og-field">{t("organization.dirAdmin.field.location")}
      <input value={location} maxLength={120} onChange={(event) => setLocation(event.target.value)}/></label>
    <label className="og-check">
      <input type="checkbox" checked={hidden} onChange={(event) => setHidden(event.target.checked)}/>
      <span>{t("organization.users.hideFromDirectory")}</span>
    </label>
    {attributes.map((attr) => (
      <label key={attr.key} className="og-field">
        {attr.label}
        {attr.valueType === "boolean"
          ? <select value={custom[attr.key] ?? ""} onChange={(event) => setCustom((prev) => ({ ...prev, [attr.key]: event.target.value }))}>
            <option value="">—</option>
            <option value="true">{t("organization.dirAdmin.yes")}</option>
            <option value="false">{t("organization.dirAdmin.no")}</option>
          </select>
          : <input
            type={attr.valueType === "number" ? "number" : attr.valueType === "date" ? "date" : "text"}
            value={custom[attr.key] ?? ""}
            onChange={(event) => setCustom((prev) => ({ ...prev, [attr.key]: event.target.value }))}
          />}
      </label>
    ))}
  </FormDialog>;
}
