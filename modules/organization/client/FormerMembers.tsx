import { useCallback, useEffect, useRef, useState } from "react";
import { Avatar } from "@open-workspace/client-core/AccountMenu";
import { useT } from "@open-workspace/client-core/i18n";
import { forgetCards } from "@open-workspace/client-core/people/directory";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { workspaceRoles, type Member, type WorkspaceRole } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, useAnswer, useDate, useReader, useRefusal, useRoleName } from "./shared";

/*
 * Admin › Directory › Former members (OFF1):
 * Displays the organization's departed-avatar privacy toggle, searchable archive of departed members with
 * grayscale avatars and Former member / Deleted user badges, Restore member (rehire) flow, and permanent
 * Erase personal data confirmation flow (honoring legal holds).
 */

export const DEPARTED_SHOW_AVATAR_KEY = ["organization", "departed", "showAvatar"].join(".");

export interface FormerMemberEntry extends Member {
  departmentPath?: string;
}

interface FormerMembersResponse {
  members: FormerMemberEntry[];
  total: number;
  showAvatar: boolean;
}

interface OrgSettingEntry {
  key: string;
  effective: { value?: unknown; locked?: { by: string; reason: string } };
  own?: { version: number };
}

export function useHandover(member: Member, { transferring = false, revision = 0, reviewing = false }: {
  transferring?: boolean;
  revision?: number;
  reviewing?: boolean;
} = {}) {
  const t = useT();
  const { whole } = useReader();
  const { answer, failure } = useAnswer<Member[]>(whole ? "organization.member.list" : undefined, { responsibilitiesFor: member.userId }, revision);
  const responsibilities = answer?.find(person => person.userId === member.userId)?.responsibilities;
  if (!whole || !responsibilities) return { blocked: whole, loading: whole && !answer && !failure, summary: <Failure text={failure}/> };
  const { organizationHead, departments, groups, assets = [], adminAssignments = [] } = responsibilities;
  const showGrants = !reviewing && adminAssignments.length > 0;
  const needsTransfer = !transferring && assets.some(asset => asset.role === "responsible");
  const blocked = groups.some(group => group.lastOwner);
  const summary = organizationHead || departments.length || groups.length || assets.length || showGrants ? <fieldset className="og-transfer">
    <legend>{t(reviewing ? "organization.grants.business" : "organization.users.handover")}</legend>
    {showGrants && <p><a href={`#/admin/p/console.roles/person/${encodeURIComponent(member.userId)}`}>{t("organization.grants.review", { count: adminAssignments.length })}</a></p>}
    {organizationHead && <a href="#/admin/p/organization.account">{t("organization.account.heads")}</a>}
    {departments.map(department => <p key={department.id}>
      <a href={`#/admin/p/organization.units/${encodeURIComponent(department.id)}`}>{department.name}</a> · {t("organization.departments.heads")}
    </p>)}
    {groups.map(group => <p key={group.id}>
      <a href={`#/groups/${encodeURIComponent(group.id)}/members`}>{group.name}</a> · {t(group.role === "owner" ? "organization.groups.role.owner" : "organization.groups.role.manager")}
      {group.lastOwner && <strong> · {t("organization.users.lastOwner")}</strong>}
    </p>)}
    {assets.map(asset => <p key={asset.id}>
      <a href={`#/agents/shared/${encodeURIComponent(asset.id)}`}>{asset.name}</a> · {t(asset.role === "responsible" ? "organization.users.serviceOwner" : reviewing ? "organization.grants.maintainer" : "organization.users.serviceMaintainer")}
    </p>)}
    {!reviewing && needsTransfer && <p role="alert">{t("organization.users.serviceTransfer")}</p>}
    {!reviewing && blocked && <p role="alert">{t("organization.users.handoverRequired")}</p>}
  </fieldset> : null;
  return { blocked: blocked || needsTransfer, summary, responsibilities };
}

export function OffboardDialog({ member, onClose, onDone }: {
  member: Member;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [reason, setReason] = useState("");
  const handover = useHandover(member);
  return <FormDialog
    disabled={handover.blocked}
    title={t("organization.users.offboardTitle", { name: member.name })}
    action={t("organization.users.markDeparted")}
    destructive
    onClose={onClose}
    onSubmit={() => capability("organization.member.offboard", {
      userId: member.userId,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    }).then(() => {
      forgetCards();
      onDone();
    })}>
    <p>{t("organization.users.offboardLead")}</p>
    {handover.summary}
    <label className="og-field">
      {t("organization.users.offboardReason")}
      <input
        value={reason}
        maxLength={500}
        placeholder={t("organization.users.offboardReasonPlaceholder")}
        onChange={(event) => setReason(event.target.value)}
        autoFocus
      />
    </label>
  </FormDialog>;
}

function RehireDialog({ member, roles, onClose, onDone }: {
  member: FormerMemberEntry;
  roles: readonly WorkspaceRole[];
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const roleName = useRoleName();
  const initialRole = roles.includes(member.role) ? member.role : "member";
  const [role, setRole] = useState<WorkspaceRole>(initialRole);
  return <FormDialog
    title={t("organization.former.restoreTitle", { name: member.name || t("organization.former.deletedUser") })}
    action={t("organization.former.restore")}
    onClose={onClose}
    onSubmit={() => capability("organization.member.rehire", { userId: member.userId, role }).then(() => {
      forgetCards();
      onDone();
    })}>
    <p>{t("organization.former.restoreLead")}</p>
    <label className="og-field">
      {t("organization.role")}
      <SelectControl value={role} onChange={(event) => setRole(event.target.value as WorkspaceRole)}>
        {roles.map((each) => <option key={each} value={each}>{roleName(each)}</option>)}
      </SelectControl>
    </label>
  </FormDialog>;
}

function EraseDialog({ member, onClose, onDone }: {
  member: FormerMemberEntry;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [confirmed, setConfirmed] = useState(false);
  return <FormDialog
    title={t("organization.former.eraseTitle", { name: member.name || t("organization.former.deletedUser") })}
    action={t("organization.former.erase")}
    destructive
    disabled={!confirmed}
    onClose={onClose}
    onSubmit={() => capability("organization.member.erase", { userId: member.userId, confirm: true }).then(() => {
      forgetCards();
      onDone();
    })}>
    <p>{t("organization.former.eraseLead")}</p>
    <label className="og-check">
      <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)}/>
      <span>{t("organization.former.eraseConfirm")}</span>
    </label>
  </FormDialog>;
}

export function FormerMembersPanel({ onRestored, onCountChange }: {
  onRestored: () => void;
  onCountChange?: (total: number) => void;
}) {
  const t = useT();
  const date = useDate();
  const reader = useReader(adminPrivilegeIds.peopleManage);
  const refusal = useRefusal();
  const refusalRef = useRef(refusal);
  refusalRef.current = refusal;
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;

  const [query, setQuery] = useState("");
  const [list, setList] = useState<FormerMemberEntry[]>();
  const [total, setTotal] = useState(0);
  const [showAvatar, setShowAvatar] = useState(true);
  const [settingEntry, setSettingEntry] = useState<OrgSettingEntry>();
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policySaved, setPolicySaved] = useState(false);
  const [failure, setFailure] = useState("");
  const [restoring, setRestoring] = useState<FormerMemberEntry>();
  const [erasing, setErasing] = useState<FormerMemberEntry>();

  const offered = workspaceRoles.filter((role) => reader.owner || role !== "owner");

  const loadSetting = useCallback(async () => {
    try {
      const listed = await capability<OrgSettingEntry[]>("admin.setting.list", { scope: "organization" });
      const found = listed.find((entry) => entry.key === DEPARTED_SHOW_AVATAR_KEY);
      setSettingEntry(found);
      if (found && typeof found.effective.value === "boolean") {
        setShowAvatar(found.effective.value);
      }
    } catch {
      // Setting list may be unavailable in restricted roles; fall back to list response.
    }
  }, []);

  const loadList = useCallback(async (searchText: string) => {
    setFailure("");
    try {
      const answer = await capability<FormerMembersResponse>("organization.member.former.list", {
        ...(searchText.trim() ? { query: searchText.trim() } : {}),
        limit: 200,
      });
      setList(answer.members);
      setTotal(answer.total);
      setShowAvatar(answer.showAvatar);
      if (!searchText.trim()) onCountChangeRef.current?.(answer.total);
    } catch (error: unknown) {
      setFailure(refusalRef.current(error));
    }
  }, []);

  useEffect(() => {
    void loadSetting();
  }, [loadSetting]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadList(query);
    }, query ? 150 : 0);
    return () => window.clearTimeout(timer);
  }, [query, loadList]);

  const toggleShowAvatar = async (next: boolean) => {
    setPolicyBusy(true);
    setPolicySaved(false);
    setFailure("");
    const previous = showAvatar;
    setShowAvatar(next);
    try {
      const listed = await capability<OrgSettingEntry[]>("admin.setting.list", { scope: "organization" });
      const current = listed.find((entry) => entry.key === DEPARTED_SHOW_AVATAR_KEY);
      await capability("admin.setting.change", {
        key: DEPARTED_SHOW_AVATAR_KEY,
        value: next,
        expectedVersion: current?.own?.version ?? settingEntry?.own?.version ?? 0,
      });
      forgetCards();
      await Promise.all([loadSetting(), loadList(query)]);
      setPolicySaved(true);
    } catch (error: unknown) {
      setShowAvatar(previous);
      setFailure(refusal(error));
    } finally {
      setPolicyBusy(false);
    }
  };

  const lockedReason = settingEntry?.effective.locked?.reason;

  return <section className="og-former-section" aria-label={t("organization.former.title")}>
    <Failure text={failure}/>
    <div className="og-former-policy">
      <label className="og-check og-former-toggle">
        <input
          type="checkbox"
          checked={showAvatar}
          disabled={policyBusy || Boolean(lockedReason)}
          onChange={(event) => void toggleShowAvatar(event.target.checked)}
        />
        <span>
          <strong>{t("organization.former.showAvatar")}</strong>
          <small className="og-reading">{lockedReason || t("organization.former.showAvatarLead")}</small>
        </span>
      </label>
      {policySaved && <span className="ad-status" role="status">{t("organization.saved")}</span>}
    </div>

    <div className="og-inline og-former-toolbar">
      <input
        type="search"
        className="ad-input"
        value={query}
        placeholder={t("organization.former.searchPlaceholder")}
        aria-label={t("organization.former.searchPlaceholder")}
        onChange={(event) => setQuery(event.target.value)}
      />
      <span className="og-former-count">{t("organization.former.count", { count: total })}</span>
    </div>

    {!list && !failure && <LoadingBar label={t("organization.loading")}/>}
    {list && (list.length === 0
      ? <p className="ad-message">{query.trim() ? t("organization.former.noneMatching") : t("organization.former.none")}</p>
      : <div className="og-table-wrap"><table className="ad-table og-table og-users-table" aria-label={t("organization.former.title")}>
        <thead><tr>
          <th>{t("organization.name")}</th>
          <th>{t("organization.email")}</th>
          <th>{t("organization.former.departmentTitle")}</th>
          <th>{t("organization.former.departedOn")}</th>
          <th><span className="og-hidden">{t("organization.actions")}</span></th>
        </tr></thead>
        <tbody>{list.map((member) => {
          const erased = Boolean(member.erased);
          const displayName = erased ? t("organization.former.deletedUser") : (member.name || t("organization.former.deletedUser"));
          const detailParts = [member.departmentPath, member.title].filter(Boolean);
          const lockedOwner = !reader.owner && member.role === "owner";
          return <tr key={member.userId} className="og-departed-row">
            <td>
              <span className="og-person">
                <span className="og-departed-avatar">
                  <Avatar
                    user={{
                      id: member.userId,
                      name: displayName,
                      picture: !erased && showAvatar ? member.picture : undefined,
                    }}
                    avatarStyle={!erased && showAvatar ? undefined : "initials"}
                    size={32}
                  />
                </span>
                <span className="og-former-identity">
                  <span>{displayName}</span>
                  <span className={`ad-status ${erased ? "og-erased" : "og-departed"}`}>
                    {erased ? t("organization.former.deletedUser") : t("organization.former.badge")}
                  </span>
                </span>
              </span>
            </td>
            <td>{!erased && member.email ? member.email : "—"}</td>
            <td>{!erased && detailParts.length > 0 ? detailParts.join(" · ") : "—"}</td>
            <td className="og-joined">{member.departedAt !== undefined ? date(member.departedAt) : "—"}</td>
            <td className="og-row-actions"><div className="og-users-actions">
              {!erased && !lockedOwner && <>
                <button type="button" className="ad-button" onClick={() => setRestoring(member)}>
                  {t("organization.former.restore")}
                </button>
                <button type="button" className="ad-button og-destructive-btn" onClick={() => setErasing(member)}>
                  {t("organization.former.erase")}
                </button>
              </>}
            </div></td>
          </tr>;
        })}</tbody>
      </table></div>)}

    {restoring && <RehireDialog
      member={restoring}
      roles={offered}
      onClose={() => setRestoring(undefined)}
      onDone={() => {
        setRestoring(undefined);
        void loadList(query);
        onRestored();
      }}
    />}
    {erasing && <EraseDialog
      member={erasing}
      onClose={() => setErasing(undefined)}
      onDone={() => {
        setErasing(undefined);
        void loadList(query);
      }}
    />}
  </section>;
}
