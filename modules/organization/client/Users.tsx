import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import {
  accountCapabilities,
  OWN_ACCOUNTS,
  passwordReport,
  type ActivationSummary,
  type PasswordReportRow,
} from "@open-workspace/core/accounts";
import { useSession } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { provideAdminSurface } from "@open-workspace/client-core/surface";
import { forgetCards } from "@open-workspace/client-core/people/directory";
import { PersonChip, PersonName } from "@open-workspace/client-core/people/PersonCard";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Chip } from "@open-workspace/client-core/ui/Chip";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { Menu, type MenuEntry } from "@open-workspace/client-core/ui/Menu";
import { Tabs } from "@open-workspace/client-core/ui/Tabs";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { CircleCheck, CirclePause, Contact, EllipsisVertical, History, KeyRound, LogOut, MailPlus, PenLine, RefreshCw, UserMinus, UserPlus } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import type { MailSenderView } from "@open-workspace/core/notification";
import { peopleCapabilities } from "@open-workspace/core/people";
import type { DirectoryAttributeDefinition, DirectoryAttributeValue, SeatOverview } from "@open-workspace/core/directory-admin";
import { workspaceRoles, type Invitation, type Member, type WorkspaceRole } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, Heading, useAnswer, useDate, useReader, useRefusal, useRoleName } from "./shared";
import { FormerMembersPanel, OffboardDialog, useHandover } from "./FormerMembers";
import {
  BatchActivationDialog,
  MemberActivationDialog,
  OUTBOUND_SETTINGS_HREF,
  ShownLinkDialog,
} from "./UserOnboardingDialogs";

/**
 * Directory › Users: the organization's members, with their role and whether they are active or pending
 * activation, and the addresses invited who have not signed in yet. Administrators invite, regenerate or
 * resend invitations, issue or revoke one-time activation codes, change roles, suspend and remove; owners
 * alone make owners. Everyone else in the organization sees the list.
 */
export default function Users() {
  const t = useT();
  const date = useDate();
  const roleName = useRoleName();
  const reader = useReader(adminPrivilegeIds.peopleManage);
  const refusal = useRefusal();
  const session = useSession();
  const own = Boolean(session?.methods.some((method) => method.id === OWN_ACCOUNTS));
  const hasExternalProvider = Boolean(session?.methods.some((method) => Boolean(method.start)));
  const organizationName = session?.principal?.workspace?.name ?? "";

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
  const [activating, setActivating] = useState<Member>();
  const [batchActivating, setBatchActivating] = useState(false);
  const [memberFilter, setMemberFilter] = useState<"all" | "no_manager" | "pending_activation">("all");
  const [search, setSearch] = useState("");
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [busyInvitationIds, setBusyInvitationIds] = useState<ReadonlySet<string>>(() => new Set());
  const [mailReady, setMailReady] = useState(false);
  // A role that invites people need not be one that reads the sender: then nothing is said about it.
  const [mailRefused, setMailRefused] = useState(false);
  const [credentialRows, setCredentialRows] = useState<PasswordReportRow[]>([]);
  const [activationRecords, setActivationRecords] = useState<ActivationSummary[]>([]);
  const onboardingPass = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // A link shown once: an invitation's, or a recovery link for a member who lost their way in (K7).
  const [shown, setShown] = useState<{
    title: string;
    lead: string;
    link: string;
    email?: string;
    kind: "invitation" | "recovery";
  }>();

  useEffect(() => {
    if (!reader.administers) return;
    let active = true;
    capability<{ total: number }>("organization.member.former.list", { limit: 1 })
      .then((res) => { if (active) setFormerCount(res.total); })
      .catch(() => undefined);
    capability<MailSenderView>("outbound.sender.get")
      .then((view) => { if (active) setMailReady(view.state === "ready"); })
      .catch((error: unknown) => {
        if (!active) return;
        setMailReady(false);
        setMailRefused(error instanceof CapabilityRefusal && error.code === "forbidden");
      });
    return () => { active = false; };
  }, [reader.administers]);

  const reloadOnboarding = useCallback(() => {
    const version = ++onboardingPass.current;
    if (!reader.administers || !own) {
      setCredentialRows([]);
      setActivationRecords([]);
      return;
    }
    capability<{ accounts: PasswordReportRow[] }>(passwordReport.id)
      .then((res) => { if (mounted.current && onboardingPass.current === version) setCredentialRows(res.accounts ?? []); })
      .catch(() => undefined);
    capability<{ activations: ActivationSummary[] }>(accountCapabilities.listActivations.id)
      .then((res) => { if (mounted.current && onboardingPass.current === version) setActivationRecords(res.activations ?? []); })
      .catch(() => undefined);
  }, [reader.administers, own]);

  useEffect(() => {
    reloadOnboarding();
  }, [reloadOnboarding, members.answer]);

  const unactivatedUserIds = useMemo(() => {
    const ids = new Set<string>();
    for (const row of credentialRows) {
      if (!row.password && row.passkeys === 0) ids.add(row.userId);
    }
    return ids;
  }, [credentialRows]);

  const activationsByUser = useMemo(() => {
    const grouped = new Map<string, ActivationSummary[]>();
    for (const record of activationRecords) {
      const list = grouped.get(record.userId);
      if (list) list.push(record);
      else grouped.set(record.userId, [record]);
    }
    return grouped;
  }, [activationRecords]);

  const pendingCodeUserIds = useMemo(() => {
    const ids = new Set<string>();
    for (const record of activationRecords) {
      if (record.status === "pending") ids.add(record.userId);
    }
    return ids;
  }, [activationRecords]);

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
  const pendingActivationMembers = useMemo(
    () => (members.answer ?? []).filter((m) =>
      own
      && m.state === "active"
      && unactivatedUserIds.has(m.userId)
      && m.userId !== reader.id
      && (reader.owner || m.role !== "owner")
      && Boolean(m.email),
    ),
    [members.answer, own, unactivatedUserIds, reader.id, reader.owner],
  );

  useEffect(() => {
    if (memberFilter === "pending_activation" && pendingActivationMembers.length === 0) {
      setMemberFilter("all");
    }
  }, [memberFilter, pendingActivationMembers.length]);

  const visibleMembers = useMemo(() => {
    const base = memberFilter === "no_manager"
      ? noManagerMembers
      : memberFilter === "pending_activation"
        ? pendingActivationMembers
        : (members.answer ?? []);
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter((member) =>
      member.name.toLowerCase().includes(q)
      || (member.email?.toLowerCase().includes(q) ?? false)
      || (member.reading?.toLowerCase().includes(q) ?? false)
      || (member.employeeId?.toLowerCase().includes(q) ?? false),
    );
  }, [memberFilter, noManagerMembers, pendingActivationMembers, members.answer, search]);

  const usersHref = "#/admin/p/organization.users";
  useEffect(() => provideAdminSurface({
    app: "admin",
    page: usersHref.slice("#/admin/p/".length),
    ...(profiling ? { selectedUserId: profiling.userId } : reading ? { selectedUserId: reading.userId } : removing ? { selectedUserId: removing.userId } : {}),
  }, usersHref, "editor"), [profiling, reading, removing]);

  const recover = (member: Member) => {
    setFailure("");
    setNotice("");
    capability<{ link: string }>("identity.account.recoverylink", { userId: member.userId })
      .then(({ link }) => setShown({
        title: t("organization.users.recoveryTitle", { name: member.name }),
        lead: t("organization.users.recoveryLead"),
        link,
        kind: "recovery",
      }))
      .catch((error: unknown) => setFailure(refusal(error)));
  };
  const pending = invitations.answer ?? [];
  // Owners make owners; an administrator offers the roles below it.
  const offered = workspaceRoles.filter((role) => role === "owner" ? reader.owner : role === "admin" ? reader.whole : true);

  const change = (member: Member, patch: { role?: WorkspaceRole; state?: "active" | "suspended" }) => {
    setFailure("");
    setNotice("");
    capability<Member>("organization.member.update", { userId: member.userId, ...patch })
      .then(members.reload).catch((error: unknown) => setFailure(refusal(error)));
  };
  const setInvitationBusy = (id: string, busy: boolean) => {
    setBusyInvitationIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const revoke = (invitation: Invitation) => {
    setFailure("");
    setNotice("");
    setInvitationBusy(invitation.id, true);
    capability<{ revoked: string }>("organization.invitation.revoke", { id: invitation.id })
      .then(() => invitations.reload())
      .catch((error: unknown) => setFailure(refusal(error)))
      .finally(() => setInvitationBusy(invitation.id, false));
  };
  const renewInvitation = (invitation: Invitation, asLink: boolean) => {
    setFailure("");
    setNotice("");
    setInvitationBusy(invitation.id, true);
    capability<{ link?: string }>("organization.invitation.create", {
      email: invitation.email,
      role: invitation.role,
      ...(invitation.primaryDepartmentId ? { primaryDepartmentId: invitation.primaryDepartmentId } : {}),
      ...(asLink ? { link: true } : {}),
    })
      .then((answer) => {
        invitations.reload();
        if (answer.link) {
          setShown({
            title: t("organization.users.inviteLinkTitle"),
            lead: t("organization.users.inviteLinkRenewedLead"),
            link: answer.link,
            email: invitation.email,
            kind: "invitation",
          });
        } else if (!asLink) {
          setNotice(t("organization.invitations.resentNotice", { email: invitation.email }));
        }
      })
      .catch((error: unknown) => setFailure(refusal(error)))
      .finally(() => setInvitationBusy(invitation.id, false));
  };

  return <>
    <Heading title={t("organization.users.title")} lead={t("organization.users.lead")}>
      {reader.administers && <>
        <a href="#/admin/p/organization.csvImport" className="ad-button">{t("organization.csv.title")}</a>
        <button type="button" className="ad-button primary" onClick={() => setInviting(true)}><MailPlus size={16}/>{t("organization.users.invite")}</button>
      </>}
    </Heading>
    <Failure text={members.failure || failure}/>
    {notice && <p className="og-info-banner" role="status">{notice}</p>}
    {reader.administers && <Tabs className="og-directory-tabs" value={tab} aria-label={t("organization.users.viewTabs")}
      onValueChange={value => setTab(value === "former" ? "former" : "active")}
      items={[
        { value: "active", label: t("organization.users.tabActive", { count: members.answer?.length ?? 0 }) },
        { value: "former", label: formerCount !== undefined
          ? t("organization.users.tabFormerCount", { count: formerCount }) : t("organization.former.title") },
      ]}/>}
    {tab === "former" && reader.administers ? <FormerMembersPanel
      onCountChange={setFormerCount}
      onRestored={() => {
        members.reload();
        seats.reload();
        reloadOnboarding();
      }}
    /> : <>
    {seats.answer && <div className="og-seat-banner" role="region" aria-label={t("organization.seats.title")}>
      <div className="og-seat-bar-head">
        <div className="og-seat-bar-lead">
          <span>{t("organization.seats.usage", { active: seats.answer.activeSeats, limit: seats.answer.limit, percent: seats.answer.utilizationPercent })}</span>
          <span className={`ad-status og-seat-${seats.answer.status}`}>{t(`organization.seats.status.${seats.answer.status}`)}</span>
        </div>
        {reader.holds(adminPrivilegeIds.organizationDirectoryManage) && <a href="#/admin/p/organization.account" className="ad-button">{t("organization.seats.manage")}</a>}
      </div>
    </div>}

    {own && reader.administers && pendingActivationMembers.length > 0 && (
      <div className="og-onboarding-banner" role="region" aria-label={t("organization.users.pendingBannerLabel")}>
        <div className="og-onboarding-banner-text">
          <strong>{t("organization.users.pendingBannerTitle", { count: pendingActivationMembers.length })}</strong>
          <span>{t("organization.users.pendingBannerLead")}</span>
        </div>
        <div className="og-onboarding-banner-actions">
          {memberFilter !== "pending_activation" && (
            <button
              type="button"
              className="ad-button"
              onClick={() => setMemberFilter("pending_activation")}
            >
              {t("organization.users.filterPendingShort")}
            </button>
          )}
          <button
            type="button"
            className="ad-button primary"
            onClick={() => setBatchActivating(true)}
          >
            <KeyRound size={16}/>
            {t("organization.users.issueBatchActivation")}
          </button>
        </div>
      </div>
    )}

    {!members.answer && !members.failure && <LoadingBar label={t("organization.loading")}/>}
    {members.answer && <div className="og-users-toolbar">
      <div className="og-inline" role="group" aria-label={t("organization.users.filterByManager")}>
        <Chip selected={memberFilter === "all"} onClick={() => setMemberFilter("all")}>
          {t("organization.users.filterAll", { count: members.answer.length })}
        </Chip>
        <Chip selected={memberFilter === "no_manager"} onClick={() => setMemberFilter("no_manager")}>
          {t("organization.users.filterNoManager", { count: noManagerMembers.length })}
        </Chip>
        {own && reader.administers && pendingActivationMembers.length > 0 &&
          <Chip selected={memberFilter === "pending_activation"} onClick={() => setMemberFilter("pending_activation")}>
            {t("organization.users.filterPendingActivation", { count: pendingActivationMembers.length })}
          </Chip>}
      </div>
      <TextField
        type="search"
        className="og-users-search"
        aria-label={t("organization.users.searchLabel")}
        placeholder={t("organization.users.searchPlaceholder")}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
    </div>}
    {members.answer && (visibleMembers.length === 0
      ? <p className="ad-message">{t("organization.users.noneMatching")}</p>
      : <div className="og-table-wrap"><table className="ad-table ad-records og-table og-users-table" aria-label={t("organization.users.title")}>
      <thead><tr>
        <th>{t("organization.name")}</th><th>{t("organization.role")}</th>
        <th>{t("organization.departments.manager")}</th>
        <th>{t("organization.status")}</th><th>{t("organization.joined")}</th>{reader.administers && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
      </tr></thead>
      <tbody>{visibleMembers.map((member) => {
        const self = member.userId === reader.id;
        // An administrator leaves owners to the owners, and an admin role leaves administrators to the administrators.
        const locked = (!reader.owner && member.role === "owner") || (!reader.whole && member.role === "admin");
        const manager = member.managerId ? membersById.get(member.managerId) : undefined;
        const isPendingActivation = own && member.state === "active" && unactivatedUserIds.has(member.userId);
        const userActivations = activationsByUser.get(member.userId) ?? [];
        const latestPendingCode = userActivations.find((entry) => entry.status === "pending");
        const latestActivation = userActivations[0];
        const actions: MenuEntry[] = [];
        if (reader.administers && !locked && !self) {
          if (own && reader.administrator && !isPendingActivation) {
            actions.push({ id: "recovery", icon: KeyRound, label: t("organization.users.recoveryLink"), onSelect: () => recover(member) });
          }
          const active = member.state === "active";
          actions.push(
            { id: "state", icon: active ? CirclePause : CircleCheck, label: t(active ? "organization.users.suspend" : "organization.users.reactivate"),
              onSelect: () => change(member, { state: active ? "suspended" : "active" }) },
            { id: "offboard", icon: LogOut, label: t("organization.users.markDeparted"), onSelect: () => setOffboarding(member) },
            { id: "divider", separator: true },
            { id: "remove", icon: UserMinus, label: t("organization.users.removeName", { name: member.name }), danger: true, onSelect: () => setRemoving(member) },
          );
        }

        return <tr key={member.userId} className={member.state === "suspended" ? "og-suspended" : undefined}>
          <td className="ad-record-title"><span className="og-person"><PersonChip id={member.userId} name={member.name} picture={member.picture} size={32} avatarOnly defer/>
            <span><PersonName id={member.userId} entry={member}/>{self && <em>{t("organization.you")}</em>}
              {member.hiddenFromDirectory && <span className="ad-status og-suspended">{t("organization.users.hiddenBadge")}</span>}
              {member.reading && <small className="og-reading">{member.reading}</small>}
              {member.email && <small className="og-reading">{member.email}</small>}</span>
            {(self || reader.administrator) && member.state === "active" &&
              <IconButton size="sm" icon={PenLine} title={t("organization.users.setReading")}
                label={t("organization.users.readingOf", { name: member.name })} onClick={() => setReading(member)}/>}
          </span></td>
          <td data-label={t("organization.role")}>{reader.administers && !locked
            ? <SelectControl className="ad-input og-select" aria-label={t("organization.roleOf", { name: member.name })} value={member.role}
              onChange={(event) => change(member, { role: event.target.value as WorkspaceRole })}>
              {offered.map((role) => <option key={role} value={role}>{roleName(role)}</option>)}
            </SelectControl>
            : roleName(member.role)}</td>
          <td data-label={t("organization.departments.manager")}>
            <div className="og-manager-cell">
              {manager ? <PersonChip id={manager.userId} name={manager.name} size={22}/>
                : member.role === "guest" ? "—" : <span className="ad-hint">{t("organization.departments.noManager")}</span>}
              {reader.administers && member.state === "active" && member.role !== "guest" && !locked &&
                <IconButton size="sm" icon={manager ? PenLine : UserPlus} label={t("organization.users.assignManager")} onClick={() => setAssigningManager(member)}/>}
            </div>
          </td>
          <td className="ad-record-status">
            {isPendingActivation ? (
              <div className="og-status-stack">
                <span className="ad-status og-pending">{t("organization.users.statePendingActivation")}</span>
                <small className="og-status-meta">
                  {latestPendingCode
                    ? t("organization.users.activationExpires", { date: date(latestPendingCode.expiresAt) })
                    : latestActivation?.status === "expired"
                      ? t("organization.users.activationExpired")
                      : t("organization.users.activationNotIssued")}
                </small>
              </div>
            ) : (
              <span className={`ad-status og-${member.state}`}>{t(`organization.state.${member.state}`)}</span>
            )}
          </td>
          <td className="og-joined" data-label={t("organization.joined")}>{date(member.joinedAt)}</td>
          {reader.administers && <td className="og-row-actions"><div className="og-users-actions">
            {own && isPendingActivation && !locked && !self && member.email && (
              <button type="button" className="ad-button" onClick={() => setActivating(member)}>
                <KeyRound size={16}/>{t("organization.users.activationCode")}
              </button>
            )}
            {reader.holds(adminPrivilegeIds.adminRolesManage, adminPrivilegeIds.adminScopesManage) && member.role !== "guest" &&
              <Button size="sm" variant="text" href={`#/admin/p/console.roles/person/${encodeURIComponent(member.userId)}`}>{t("organization.grants.title")}</Button>}
            {reader.holds(adminPrivilegeIds.authorizationReviewRead) && member.state === "active" &&
              <IconButton size="sm" icon={History} label={t("organization.groups.access")}
                href={`#/admin/p/organization.accessReview/person/${encodeURIComponent(member.userId)}`}/>}
            {reader.administrator && <IconButton size="sm" icon={Contact} label={t("organization.users.directoryProfile")} onClick={() => setProfiling(member)}/>}
            {actions.length > 0 && <Menu trigger={<EllipsisVertical size={18} aria-hidden/>} triggerClassName="og-member-actions"
              triggerLabel={t("organization.users.moreActions", { name: member.name })} entries={actions}/>}
          </div></td>}
        </tr>;
      })}</tbody>
    </table></div>)}

    {reader.administers && <section className="og-section">
      <div className="og-section-head">
        <h2>
          {t("organization.invitations.title")}
          {pending.length > 0 && <span className="og-count-pill">{pending.length}</span>}
        </h2>
      </div>
      <Failure text={invitations.failure}/>
      {pending.length === 0 ? <p className="ad-message">{t("organization.invitations.none")}</p>
        : <div className="og-table-wrap"><table className="ad-table ad-records og-table" aria-label={t("organization.invitations.title")}>
          <thead><tr><th>{t("organization.email")}</th><th>{t("organization.role")}</th>{activeDepartments.length > 0 && <th>{t("organization.departments.primaryDepartment")}</th>}<th>{t("organization.invitations.sent")}</th>
            <th>{t("organization.invitations.ends")}</th><th><span className="og-hidden">{t("organization.actions")}</span></th></tr></thead>
          <tbody>{pending.map((invitation) => {
            const busy = busyInvitationIds.has(invitation.id);
            return <tr key={invitation.id}>
              <td className="ad-record-title">{invitation.email}</td>
              <td data-label={t("organization.role")}>{roleName(invitation.role)}</td>
              {activeDepartments.length > 0 && (
                <td data-label={t("organization.departments.primaryDepartment")}>
                  {invitation.primaryDepartmentId ? (departmentPaths.get(invitation.primaryDepartmentId) ?? invitation.primaryDepartmentId) : "—"}
                </td>
              )}
              <td data-label={t("organization.invitations.sent")}>{date(invitation.createdAt)}</td>
              <td data-label={t("organization.invitations.ends")}>{date(invitation.expiresAt)}</td>
              <td className="og-row-actions">
                <div className="og-users-actions">
                  {own && (
                    <button
                      type="button"
                      className="ad-button"
                      disabled={busy}
                      onClick={() => renewInvitation(invitation, true)}
                    >
                      <RefreshCw size={16}/>{t("organization.invitations.newLink")}
                    </button>
                  )}
                  {mailReady && (
                    <button
                      type="button"
                      className="ad-button"
                      disabled={busy}
                      onClick={() => renewInvitation(invitation, false)}
                    >
                      {t("organization.invitations.resendEmail")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ad-button"
                    disabled={busy}
                    onClick={() => revoke(invitation)}
                  >
                    {t("organization.invitations.revoke")}
                  </button>
                </div>
              </td>
            </tr>;
          })}</tbody>
        </table></div>}
    </section>}
    </>}

    {inviting && <Invite
      roles={offered}
      mailRefused={mailRefused}
      departments={activeDepartments}
      own={own}
      mailReady={mailReady}
      hasExternalProvider={hasExternalProvider}
      onClose={() => setInviting(false)}
      onDone={({ email, link }) => {
        invitations.reload();
        setNotice("");
        if (link) {
          setShown({
            title: t("organization.users.inviteLinkTitle"),
            lead: t("organization.users.inviteLinkLead"),
            link,
            email,
            kind: "invitation",
          });
        } else {
          setNotice(mailReady
            ? t("organization.users.inviteSentEmailNotice", { email })
            : t("organization.users.inviteCreatedNotice", { email }));
        }
      }}
    />}
    {shown && <ShownLinkDialog
      title={shown.title}
      lead={shown.lead}
      link={shown.link}
      email={shown.email}
      organizationName={organizationName}
      kind={shown.kind}
      onClose={() => setShown(undefined)}
    />}
    {activating && <MemberActivationDialog
      member={activating}
      organizationName={organizationName}
      existingActivations={activationsByUser.get(activating.userId) ?? []}
      mailReady={mailReady}
      onClose={() => setActivating(undefined)}
      onChanged={reloadOnboarding}
    />}
    {batchActivating && <BatchActivationDialog
      members={pendingActivationMembers}
      pendingCodeUserIds={pendingCodeUserIds}
      organizationName={organizationName}
      mailReady={mailReady}
      onClose={() => setBatchActivating(false)}
      onChanged={reloadOnboarding}
    />}
    {reading && <Reading member={reading} self={reading.userId === reader.id} onClose={() => setReading(undefined)} onDone={() => { forgetCards(); members.reload(); }}/>}
    {assigningManager && <AssignManagerDialog member={assigningManager} members={members.answer ?? []} onClose={() => setAssigningManager(undefined)} onDone={() => { forgetCards(); members.reload(); }}/>}
    {profiling && <DirectoryProfileDialog member={profiling} attributes={customAttrs.answer ?? []} onClose={() => setProfiling(undefined)} onDone={() => { forgetCards(); members.reload(); }}/>}
    {offboarding && <OffboardDialog member={offboarding} onClose={() => setOffboarding(undefined)} onDone={() => {
      setOffboarding(undefined);
      members.reload();
      seats.reload();
      reloadOnboarding();
      setFormerCount((prev) => (prev ?? 0) + 1);
    }}/>}
    {removing && <Remove mayTransfer={reader.holds(adminPrivilegeIds.driveSharingManage)} member={removing} members={members.answer ?? []} onClose={() => setRemoving(undefined)} onDone={() => { members.reload(); seats.reload(); reloadOnboarding(); }}/>}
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
      <SelectControl value={managerId} onChange={(event) => setManagerId(event.target.value)} autoFocus>
        <option value="">{t("organization.departments.noManager")}</option>
        {candidates.map((candidate) => (
          <option key={candidate.userId} value={candidate.userId}>
            {candidate.name}{candidate.email ? ` (${candidate.email})` : ""}
          </option>
        ))}
      </SelectControl>
    </label>
  </FormDialog>;
}

function Invite({
  roles,
  departments,
  own,
  mailReady,
  mailRefused,
  hasExternalProvider,
  onClose,
  onDone,
}: {
  roles: readonly WorkspaceRole[];
  departments: readonly Department[];
  own: boolean;
  mailReady: boolean;
  mailRefused: boolean;
  hasExternalProvider: boolean;
  onClose: () => void;
  onDone: (result: { email: string; link?: string }) => void;
}) {
  const t = useT();
  const roleName = useRoleName();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("member");
  const [primaryDepartmentId, setPrimaryDepartmentId] = useState("");
  // Default to a shareable link when own accounts are enabled and outbound mail is not ready;
  // when Workspace mail is ready, default to sending an invitation email automatically.
  const [link, setLink] = useState(own && !mailReady);
  const needsDepartment = role !== "guest" && departments.length > 0;
  const leadText = own
    ? (link ? t("organization.users.inviteOwnLinkLead") : t("organization.users.inviteOwnEmailLead"))
    : t("organization.users.inviteLead");

  return <FormDialog
    title={t("organization.users.invite")}
    action={link ? t("organization.users.createLink") : t("organization.users.send")}
    disabled={!email.trim() || (needsDepartment && !primaryDepartmentId)}
    onClose={onClose}
    onSubmit={() => {
      const normalizedEmail = email.trim();
      return capability<{ link?: string }>("organization.invitation.create", {
        email: normalizedEmail,
        role,
        ...(needsDepartment && primaryDepartmentId ? { primaryDepartmentId } : {}),
        ...(link ? { link: true } : {}),
      }).then((answer) => onDone({ email: normalizedEmail, link: answer.link }));
    }}>
    <p>{leadText}</p>
    <label className="og-field">{t("organization.email")}
      <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoFocus required/></label>
    <label className="og-field">{t("organization.role")}
      <SelectControl value={role} onChange={(event) => {
        const nextRole = event.target.value as WorkspaceRole;
        setRole(nextRole);
        if (nextRole === "guest") setPrimaryDepartmentId("");
      }}>
        {roles.map((each) => <option key={each} value={each}>{roleName(each)}</option>)}
      </SelectControl></label>
    {needsDepartment && <label className="og-field">{t("organization.departments.primaryDepartment")}
      <SelectControl value={primaryDepartmentId} onChange={(event) => setPrimaryDepartmentId(event.target.value)} required>
        <option value="" disabled>{t("organization.users.chooseDepartment")}</option>
        {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.displayPath ?? `/${dept.name}`}</option>)}
      </SelectControl></label>}
    {own && <label className="og-check">
      <input type="checkbox" checked={link} onChange={(event) => setLink(event.target.checked)}/>
      <span>{t("organization.users.inviteByLink")}</span>
    </label>}
    {own && !link && mailReady && (
      <p className="og-info-banner">{t("organization.users.inviteMailReady")}</p>
    )}
    {own && !link && !mailReady && !mailRefused && (hasExternalProvider ? (
      <p className="og-hint">{t("organization.users.inviteNoMailSso")}</p>
    ) : (
      <p className="og-lock-banner" role="alert">
        {t("organization.users.inviteNoMailWarning")}{" "}
        <a href={OUTBOUND_SETTINGS_HREF} className="og-link">{t("organization.users.workspaceMail")}</a>
      </p>
    ))}
    {own && link && !mailReady && !mailRefused && (
      <p className="og-hint">
        {t("organization.users.inviteMailSetupHint")}{" "}
        <a href={OUTBOUND_SETTINGS_HREF} className="og-link">{t("organization.users.workspaceMail")}</a>
      </p>
    )}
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
 * handing over is Drive's capability; it runs first, so a refusal leaves the member as they were. Someone whose admin role does not reach Drive
 * (`mayTransfer`) is told that the files stay with the account instead.
 */
function Remove({ mayTransfer, member, members, onClose, onDone }: { mayTransfer: boolean; member: Member; members: Member[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [transfer, setTransfer] = useState(mayTransfer);
  const handover = useHandover(member, { transferring: transfer });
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
    disabled={handover.blocked || transfer && !successor} onClose={onClose} onSubmit={remove}>
    <p>{t("organization.users.removeLead")}</p>
    {handover.summary}
    {!mayTransfer ? <p className="og-hint">{t("organization.users.transferNotYours")}</p> : <fieldset className="og-transfer">
      <legend>{t("organization.users.transferTitle")}</legend>
      <label className="og-check"><input type="checkbox" checked={transfer} onChange={(event) => setTransfer(event.target.checked)}/>
        {t("organization.users.transferDrive")}</label>
      {transfer && <label className="og-field">{t("organization.users.transferTo")}
        <SelectControl aria-label={t("organization.users.transferTo")} value={successor} onChange={(event) => setSuccessor(event.target.value)} required>
          <option value="" disabled>{t("organization.users.transferChoose")}</option>
          {others.map((candidate) => <option key={candidate.userId} value={candidate.userId}>{candidate.name}{candidate.email ? ` (${candidate.email})` : ""}</option>)}
        </SelectControl></label>}
      <p className="og-hint">{t("organization.users.transferLead")}</p>
      {handed && <p role="status">{t("organization.users.transferred", { files: handed.files, drives: handed.drives })}
        {handed.more > 0 && ` ${t("organization.users.transferredMore", { count: handed.more })}`}</p>}
    </fieldset>}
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
          ? <SelectControl value={custom[attr.key] ?? ""} onChange={(event) => setCustom((prev) => ({ ...prev, [attr.key]: event.target.value }))}>
            <option value="">—</option>
            <option value="true">{t("organization.dirAdmin.yes")}</option>
            <option value="false">{t("organization.dirAdmin.no")}</option>
          </SelectControl>
          : <input
            type={attr.valueType === "number" ? "number" : attr.valueType === "date" ? "date" : "text"}
            value={custom[attr.key] ?? ""}
            onChange={(event) => setCustom((prev) => ({ ...prev, [attr.key]: event.target.value }))}
          />}
      </label>
    ))}
  </FormDialog>;
}
