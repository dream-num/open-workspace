import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { appName, panelLabel, startPageApps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

/*
 * Admin › Account › Start page (HP1; HOME-001 to HOME-004):
 * Configures where members land after signing in, ordered per-group overrides, and whether individuals may choose
 * their own start page in Settings › General. The list of selectable apps is driven automatically by installed,
 * enabled AppManifest entries declaring `startPage: true` (`startPageApps`), plus "Company home" when designated
 * and published.
 */

interface StartPageGroupOverride {
  groupId: string;
  groupName: string;
  target: string;
  order: number;
}

interface StartPageView {
  startPage: string;
  address: string;
  reason: string;
  organizationDefault: string;
  personalAllowed: boolean;
  personalChoice: string | null;
  companyHomeAvailable: boolean;
  groupOverrides?: StartPageGroupOverride[];
}

interface GroupSummary {
  id: string;
  name: string;
}

interface StartPageOption {
  id: string;
  label: string;
}

export default function StartPageAdmin(_props: AdminPageProps) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const servicesOff = who?.servicesOff;

  const [view, setView] = useState<StartPageView>();
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [orgTarget, setOrgTarget] = useState<string>("");
  const [newGroupId, setNewGroupId] = useState<string>("");
  const [newGroupTarget, setNewGroupTarget] = useState<string>("drive");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = useCallback(async () => {
    try {
      const [policy, orgGroups] = await Promise.all([
        callCapability<StartPageView>("workspace.startpage.get", {}),
        callCapability<GroupSummary[]>("organization.group.list", {}).catch(() => [] as GroupSummary[]),
      ]);
      setView(policy);
      setOrgTarget(policy.organizationDefault || (policy.companyHomeAvailable && policy.startPage === "company" ? "company" : "drive"));
      setGroups(orgGroups);
      setFailure(undefined);
    } catch (refusal) {
      setFailure(
        refusal instanceof CapabilityRefusal && (refusal.code === "forbidden" || refusal.code === "unauthenticated")
          ? t("admin.notAdministrator")
          : errorText(refusal),
      );
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { void load(); }, [load]);

  const options = useMemo<StartPageOption[]>(() => {
    const list: StartPageOption[] = [];
    if (view?.companyHomeAvailable) {
      list.push({ id: "company", label: t("admin.startPage.companyHome") });
    }
    const eligible = startPageApps(servicesOff);
    for (const app of eligible) {
      list.push({ id: app.id, label: appName(app, locale) });
      if (app.id === "calendar" && app.sidePanel?.route === "#/calendar/tasks" && !servicesOff?.includes("todos")) {
        list.push({ id: "tasks", label: panelLabel(app, locale) });
      }
    }
    return list;
  }, [view?.companyHomeAvailable, servicesOff, locale, t]);

  const optionLabels = useMemo(() => new Map(options.map((item) => [item.id, item.label])), [options]);
  const overrides = view?.groupOverrides ?? [];
  const overriddenIds = useMemo(() => new Set(overrides.map((entry) => entry.groupId)), [overrides]);
  const availableGroups = useMemo(() => groups.filter((group) => !overriddenIds.has(group.id)), [groups, overriddenIds]);

  useEffect(() => {
    if (!availableGroups.some((group) => group.id === newGroupId)) {
      setNewGroupId(availableGroups[0]?.id ?? "");
    }
  }, [availableGroups, newGroupId]);

  useEffect(() => {
    if (options.length > 0 && !options.some((item) => item.id === newGroupTarget)) {
      setNewGroupTarget(options[0].id);
    }
  }, [options, newGroupTarget]);

  async function saveOrg(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const updated = await callCapability<StartPageView>("workspace.startpage.set", {
        scope: "organization",
        target: orgTarget || null,
      });
      setView(updated);
      setOrgTarget(updated.organizationDefault || (updated.companyHomeAvailable && updated.startPage === "company" ? "company" : "drive"));
      setNotice(t("admin.startPage.saved"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function togglePersonal(allowed: boolean) {
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const updated = await callCapability<StartPageView>("workspace.startpage.set", {
        scope: "organization",
        personalAllowed: allowed,
      });
      setView(updated);
      setNotice(t("admin.startPage.saved"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveGroupOverride(groupId: string, target: string | null) {
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const updated = await callCapability<StartPageView>("workspace.startpage.set", {
        scope: "group",
        groupId,
        target,
      });
      setView(updated);
      setNotice(t("admin.startPage.saved"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function addGroupOverride(event: FormEvent) {
    event.preventDefault();
    if (!newGroupId || !newGroupTarget) return;
    await saveGroupOverride(newGroupId, newGroupTarget);
  }

  async function moveGroup(index: number, delta: -1 | 1) {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= overrides.length) return;
    const reordered = overrides.map((entry) => entry.groupId);
    const [moved] = reordered.splice(index, 1);
    reordered.splice(nextIndex, 0, moved);
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const updated = await callCapability<StartPageView>("workspace.startpage.set", {
        scope: "organization",
        groupOrder: reordered,
      });
      setView(updated);
      setNotice(t("admin.startPage.saved"));
    } catch (err) {
      setFailure(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <h1>{t("admin.startPage.title")}</h1>
    <p className="ad-lead">{t("admin.startPage.lead")}</p>
    {failure && <p className="ad-message" role="alert">{failure}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {!view && !failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {view && <>
      <section className="ad-setting" aria-labelledby="ad-startpage-org-heading">
        <div className="ad-setting-head">
          <h3 id="ad-startpage-org-heading">{t("admin.startPage.organizationDefault")}</h3>
          <p>{t("admin.startPage.organizationDefaultHint")}</p>
        </div>
        <div className="ad-setting-body">
          <form onSubmit={(event) => void saveOrg(event)}>
            <label htmlFor="ad-startpage-org-select" className="ad-value">{t("admin.startPage.title")}</label>
            <div className="ad-actions">
              <SelectControl
                id="ad-startpage-org-select"
                className="ad-input"
                value={orgTarget}
                disabled={busy}
                onChange={(event) => setOrgTarget(event.target.value)}
              >
                {options.map((option) => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
                {orgTarget && !optionLabels.has(orgTarget) && (
                  <option value={orgTarget}>{orgTarget}</option>
                )}
              </SelectControl>
              <button type="submit" className="ad-button primary" disabled={busy}>
                {t("admin.save")}
              </button>
            </div>
          </form>
        </div>
      </section>

      <section className="ad-setting" aria-labelledby="ad-startpage-personal-heading">
        <div className="ad-setting-head">
          <h3 id="ad-startpage-personal-heading">{t("admin.startPage.personalHeading")}</h3>
          <p>{t("admin.startPage.personalHint")}</p>
        </div>
        <div className="ad-setting-body">
          <label className="ad-switch">
            <input
              id="ad-startpage-personal-toggle"
              type="checkbox"
              role="switch"
              checked={view.personalAllowed}
              disabled={busy}
              onChange={(event) => void togglePersonal(event.target.checked)}
            />
            <span>{t("admin.startPage.allowPersonal")}</span>
          </label>
        </div>
      </section>

      <section className="ad-setting" aria-labelledby="ad-startpage-groups-heading">
        <div className="ad-setting-head">
          <h3 id="ad-startpage-groups-heading">{t("admin.startPage.groupOverrides")}</h3>
          <p>{t("admin.startPage.groupOverridesHint")}</p>
        </div>
        <div className="ad-setting-body">
          {overrides.length === 0 ? (
            <p className="ad-message">{t("admin.startPage.noGroupOverrides")}</p>
          ) : (
            <table className="ad-table">
              <thead>
                <tr>
                  <th>{t("admin.startPage.priorityColumn")}</th>
                  <th>{t("admin.startPage.groupColumn")}</th>
                  <th>{t("admin.startPage.targetColumn")}</th>
                  <th>{t("admin.startPage.actionsColumn")}</th>
                </tr>
              </thead>
              <tbody>
                {overrides.map((entry, index) => (
                  <tr key={entry.groupId}>
                    <td>{index + 1}</td>
                    <td>{entry.groupName}</td>
                    <td>
                      <SelectControl
                        className="ad-input"
                        aria-label={t("admin.startPage.groupTargetLabel", { group: entry.groupName })}
                        value={entry.target}
                        disabled={busy}
                        onChange={(event) => void saveGroupOverride(entry.groupId, event.target.value)}
                      >
                        {options.map((option) => (
                          <option key={option.id} value={option.id}>{option.label}</option>
                        ))}
                        {!optionLabels.has(entry.target) && (
                          <option value={entry.target}>{entry.target}</option>
                        )}
                      </SelectControl>
                    </td>
                    <td>
                      <div className="ad-actions">
                        <button
                          type="button"
                          className="ad-button"
                          disabled={busy || index === 0}
                          onClick={() => void moveGroup(index, -1)}
                        >
                          {t("admin.startPage.moveUp")}
                        </button>
                        <button
                          type="button"
                          className="ad-button"
                          disabled={busy || index === overrides.length - 1}
                          onClick={() => void moveGroup(index, 1)}
                        >
                          {t("admin.startPage.moveDown")}
                        </button>
                        <button
                          type="button"
                          className="ad-button"
                          disabled={busy}
                          onClick={() => void saveGroupOverride(entry.groupId, null)}
                        >
                          {t("admin.startPage.remove")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {availableGroups.length > 0 && (
            <form className="ad-actions" onSubmit={(event) => void addGroupOverride(event)}>
              <SelectControl
                className="ad-input"
                aria-label={t("admin.startPage.selectGroup")}
                value={newGroupId}
                disabled={busy}
                onChange={(event) => setNewGroupId(event.target.value)}
              >
                {availableGroups.map((group) => (
                  <option key={group.id} value={group.id}>{group.name}</option>
                ))}
              </SelectControl>
              <SelectControl
                className="ad-input"
                aria-label={t("admin.startPage.selectTarget")}
                value={newGroupTarget}
                disabled={busy}
                onChange={(event) => setNewGroupTarget(event.target.value)}
              >
                {options.map((option) => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </SelectControl>
              <button type="submit" className="ad-button" disabled={busy || !newGroupId}>
                {t("admin.startPage.addGroupOverride")}
              </button>
            </form>
          )}
        </div>
      </section>
    </>}
  </>;
}
