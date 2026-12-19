import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useCallback, useEffect, useId, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  BYTES_PER_GB, BYTES_PER_KB, BYTES_PER_MB, BYTES_PER_TB, adminStorageCapabilities, formatStorageBytes,
  type StorageDriveUsage, type StorageLimitsView, type StoragePoolOverview, type StorageUserUsage,
} from "@open-workspace/core/storage-quota";
import "./storage.css";

/*
 * Billing › Storage (BP26; STG-001 to STG-005):
 *   - Organization pooled storage overview (5 TB per active licensed seat + expansion capacity).
 *   - Breakdown across Drive, Mail, Chat and Meet.
 *   - Quota limit settings (per-seat allocation, pool expansion, default per-user cap, thresholds, hard enforcement).
 *   - Top users and shared drives tables with inline per-user and per-shared-drive limit editors.
 *   - Storage cleanup recommendations (reclaimable Trash, drafts and largest files).
 */

type SizeUnit = "B" | "KB" | "MB" | "GB" | "TB";
const unitMultiplier: Record<SizeUnit, number> = {
  B: 1,
  KB: BYTES_PER_KB,
  MB: BYTES_PER_MB,
  GB: BYTES_PER_GB,
  TB: BYTES_PER_TB,
};

function decomposeBytes(bytes: number | null | undefined): { value: string; unit: SizeUnit } {
  if (bytes === null || bytes === undefined) return { value: "", unit: "GB" };
  if (bytes === 0) return { value: "0", unit: "GB" };
  if (bytes >= BYTES_PER_TB && bytes % BYTES_PER_TB === 0) return { value: String(bytes / BYTES_PER_TB), unit: "TB" };
  if (bytes >= BYTES_PER_GB && bytes % BYTES_PER_GB === 0) return { value: String(bytes / BYTES_PER_GB), unit: "GB" };
  if (bytes >= BYTES_PER_MB && bytes % BYTES_PER_MB === 0) return { value: String(bytes / BYTES_PER_MB), unit: "MB" };
  if (bytes >= BYTES_PER_KB && bytes % BYTES_PER_KB === 0) return { value: String(bytes / BYTES_PER_KB), unit: "KB" };
  if (bytes < BYTES_PER_KB) return { value: String(bytes), unit: "B" };
  if (bytes >= BYTES_PER_TB) return { value: String(Math.round((bytes / BYTES_PER_TB) * 100) / 100), unit: "TB" };
  if (bytes >= BYTES_PER_GB) return { value: String(Math.round((bytes / BYTES_PER_GB) * 100) / 100), unit: "GB" };
  if (bytes >= BYTES_PER_MB) return { value: String(Math.round((bytes / BYTES_PER_MB) * 100) / 100), unit: "MB" };
  return { value: String(Math.round((bytes / BYTES_PER_KB) * 100) / 100), unit: "KB" };
}

function parseBytesInput(raw: string, unit: SizeUnit): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return Number.NaN;
  return Math.round(num * unitMultiplier[unit]);
}

export default function Storage() {
  const t = useT();
  const workspace = useSession()?.principal?.workspace?.id;
  const usersHeadingId = useId();
  const drivesHeadingId = useId();
  const cleanupHeadingId = useId();

  const [overview, setOverview] = useState<StoragePoolOverview>();
  const [users, setUsers] = useState<StorageUserUsage[]>([]);
  const [drives, setDrives] = useState<StorageDriveUsage[]>([]);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  // Org policy form state
  const [perSeatValue, setPerSeatValue] = useState("5");
  const [perSeatUnit, setPerSeatUnit] = useState<SizeUnit>("TB");
  const [perSeatDirty, setPerSeatDirty] = useState(false);
  const [extraPoolValue, setExtraPoolValue] = useState("0");
  const [extraPoolUnit, setExtraPoolUnit] = useState<SizeUnit>("TB");
  const [extraPoolDirty, setExtraPoolDirty] = useState(false);
  const [defaultUserValue, setDefaultUserValue] = useState("");
  const [defaultUserUnit, setDefaultUserUnit] = useState<SizeUnit>("GB");
  const [defaultUserDirty, setDefaultUserDirty] = useState(false);
  const [warningPercent, setWarningPercent] = useState("80");
  const [criticalPercent, setCriticalPercent] = useState("95");
  const [enforceHardLimit, setEnforceHardLimit] = useState(true);

  // Per-user / per-drive override dialog state
  const [editingUser, setEditingUser] = useState<StorageUserUsage>();
  const [editingDrive, setEditingDrive] = useState<StorageDriveUsage>();
  const [overrideValue, setOverrideValue] = useState("");
  const [overrideUnit, setOverrideUnit] = useState<SizeUnit>("GB");
  const [overrideNote, setOverrideNote] = useState("");
  const [dialogFailure, setDialogFailure] = useState("");

  const syncForm = useCallback((data: StoragePoolOverview) => {
    const perSeat = decomposeBytes(data.limits.perSeatBytes);
    setPerSeatValue(perSeat.value);
    setPerSeatUnit(perSeat.unit);
    setPerSeatDirty(false);
    const extra = decomposeBytes(data.limits.extraPoolBytes);
    setExtraPoolValue(extra.value);
    setExtraPoolUnit(data.limits.extraPoolBytes === 0 ? "TB" : extra.unit);
    setExtraPoolDirty(false);
    const defUser = decomposeBytes(data.limits.defaultUserLimitBytes);
    setDefaultUserValue(defUser.value);
    setDefaultUserUnit(defUser.unit);
    setDefaultUserDirty(false);
    setWarningPercent(String(data.limits.warningPercent));
    setCriticalPercent(String(data.limits.criticalPercent));
    setEnforceHardLimit(data.limits.enforceHardLimit);
  }, []);

  const load = useCallback(async () => {
    try {
      const [ov, listedUsers, listedDrives] = await Promise.all([
        capability<StoragePoolOverview>(adminStorageCapabilities.overview.id, {}),
        capability<StorageUserUsage[]>(adminStorageCapabilities.usersList.id, { limit: 100 }),
        capability<StorageDriveUsage[]>(adminStorageCapabilities.drivesList.id, { limit: 100 }),
      ]);
      setOverview(ov);
      setUsers(listedUsers);
      setDrives(listedDrives);
      syncForm(ov);
      setFailure("");
    } catch (error) {
      setFailure(errorText(error));
    }
  }, [syncForm]);

  useEffect(() => { void load(); }, [load]);

  async function saveOrgPolicy(event: React.FormEvent) {
    event.preventDefault();
    const perSeatBytes = !perSeatDirty && overview ? overview.limits.perSeatBytes : parseBytesInput(perSeatValue, perSeatUnit);
    const extraPoolBytes = !extraPoolDirty && overview ? overview.limits.extraPoolBytes : parseBytesInput(extraPoolValue, extraPoolUnit);
    const defaultUserLimitBytes = !defaultUserDirty && overview ? overview.limits.defaultUserLimitBytes : parseBytesInput(defaultUserValue, defaultUserUnit);
    const warn = Number(warningPercent);
    const crit = Number(criticalPercent);
    if (perSeatBytes === null || Number.isNaN(perSeatBytes) || perSeatBytes < 1) {
      setFailure(t("admin.storage.invalidPerSeat"));
      return;
    }
    if (extraPoolBytes === null || Number.isNaN(extraPoolBytes) || extraPoolBytes < 0) {
      setFailure(t("admin.storage.invalidExtraPool"));
      return;
    }
    if (defaultUserLimitBytes !== null && Number.isNaN(defaultUserLimitBytes)) {
      setFailure(t("admin.storage.invalidUserLimit"));
      return;
    }
    if (!Number.isInteger(warn) || !Number.isInteger(crit) || warn < 1 || warn > 99 || crit < warn || crit > 100) {
      setFailure(t("admin.storage.invalidThresholds"));
      return;
    }
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<StorageLimitsView>(adminStorageCapabilities.limitsSet.id, {
        perSeatBytes,
        extraPoolBytes,
        defaultUserLimitBytes,
        warningPercent: warn,
        criticalPercent: crit,
        enforceHardLimit,
        ...(workspace ? { expectedWorkspace: workspace } : {}),
      });
      setNotice(t("admin.storage.savedNotice"));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function openUserEditor(user: StorageUserUsage) {
    const initial = decomposeBytes(user.hasOverride ? user.overrideLimitBytes : user.effectiveLimitBytes);
    setEditingDrive(undefined);
    setEditingUser(user);
    setOverrideValue(user.hasOverride ? initial.value : "");
    setOverrideUnit(initial.unit);
    setOverrideNote(user.overrideNote ?? "");
    setDialogFailure("");
  }

  function openDriveEditor(drive: StorageDriveUsage) {
    const initial = decomposeBytes(drive.limitBytes);
    setEditingUser(undefined);
    setEditingDrive(drive);
    setOverrideValue(drive.limitBytes !== null ? initial.value : "");
    setOverrideUnit(initial.unit);
    setOverrideNote(drive.note ?? "");
    setDialogFailure("");
  }

  async function saveOverride(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseBytesInput(overrideValue, overrideUnit);
    if (parsed !== null && Number.isNaN(parsed)) {
      setDialogFailure(t("admin.storage.invalidUserLimit"));
      return;
    }
    setBusy(true);
    setDialogFailure("");
    setNotice("");
    try {
      const note = overrideNote.trim();
      if (editingUser) {
        await capability<StorageLimitsView>(adminStorageCapabilities.limitsSet.id, {
          userLimit: { userId: editingUser.userId, limitBytes: parsed, ...(note ? { note } : {}) },
          ...(workspace ? { expectedWorkspace: workspace } : {}),
        });
        setEditingUser(undefined);
      } else if (editingDrive) {
        await capability<StorageLimitsView>(adminStorageCapabilities.limitsSet.id, {
          driveLimit: { driveId: editingDrive.driveId, limitBytes: parsed, ...(note ? { note } : {}) },
          ...(workspace ? { expectedWorkspace: workspace } : {}),
        });
        setEditingDrive(undefined);
      }
      setNotice(t("admin.storage.limitSavedNotice"));
      await load();
    } catch (error) {
      setDialogFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const appTotal = overview ? Math.max(1, overview.usedBytes) : 1;

  return <>
    <h1>{t("admin.storage.title")}</h1>
    <p className="ad-lead">{t("admin.storage.lead")}</p>
    {failure && <p className="ad-message" role="alert">{failure}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {!overview && !failure && <LoadingBar label={t("admin.loading")}/>}

    {overview && <>
      <div className="stg-grid">
        <section className="stg-card" aria-label={t("admin.storage.poolHeading")}>
          <div className="stg-card-head">
            <h2>{t("admin.storage.poolHeading")}</h2>
            <span className={`stg-badge ${overview.status}`}>{t(`admin.storage.status.${overview.status}`)}</span>
          </div>
          <div className="stg-big-stat">
            <strong>{formatStorageBytes(overview.usedBytes)}</strong>
            <span className="stg-muted">
              {t("admin.storage.ofPoolTotal", { total: formatStorageBytes(overview.poolTotalBytes), percent: String(overview.percentUsed) })}
            </span>
          </div>
          <div
            className="stg-meter"
            role="progressbar"
            aria-label={t("admin.storage.poolHeading")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.min(100, Math.round(overview.percentUsed))}
          >
            <div className={`stg-meter-fill ${overview.status}`} style={{ width: `${Math.min(100, Math.max(overview.usedBytes > 0 ? 1 : 0, overview.percentUsed))}%` }}/>
          </div>
          <p className="stg-muted">
            {t("admin.storage.poolFormula", {
              seats: String(overview.licensedSeats),
              perSeat: formatStorageBytes(overview.perSeatBytes),
              extra: formatStorageBytes(overview.extraPoolBytes),
              remaining: formatStorageBytes(overview.remainingBytes),
            })}
          </p>
        </section>

        <section className="stg-card" aria-label={t("admin.storage.appsHeading")}>
          <div className="stg-card-head">
            <h2>{t("admin.storage.appsHeading")}</h2>
            <span className="stg-muted">{formatStorageBytes(overview.usedBytes)}</span>
          </div>
          <div className="stg-stack" aria-hidden="true">
            {overview.byApp.drive > 0 && <div className="stg-seg-drive" style={{ width: `${(overview.byApp.drive / appTotal) * 100}%` }}/>}
            {overview.byApp.mail > 0 && <div className="stg-seg-mail" style={{ width: `${(overview.byApp.mail / appTotal) * 100}%` }}/>}
            {overview.byApp.chat > 0 && <div className="stg-seg-chat" style={{ width: `${(overview.byApp.chat / appTotal) * 100}%` }}/>}
            {overview.byApp.meet > 0 && <div className="stg-seg-meet" style={{ width: `${(overview.byApp.meet / appTotal) * 100}%` }}/>}
          </div>
          <div className="stg-app-list">
            {(["drive", "mail", "chat", "meet"] as const).map((app) => (
              <div key={app} className="stg-app-item">
                <span className={`stg-dot stg-seg-${app}`} aria-hidden="true"/>
                <div className="stg-app-meta">
                  <span className="stg-muted">{t(`admin.storage.app.${app}`)}</span>
                  <strong>{formatStorageBytes(overview.byApp[app])}</strong>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      <section className="stg-card stg-card-full" aria-label={t("admin.storage.policyHeading")}>
        <div className="stg-card-head">
          <h2>{t("admin.storage.policyHeading")}</h2>
        </div>
        <form onSubmit={(event) => void saveOrgPolicy(event)}>
          <div className="stg-form-grid">
            <div className="ad-field">
              <label htmlFor="stg-per-seat">{t("admin.storage.perSeatLabel")}</label>
              <div className="stg-amount">
                <input id="stg-per-seat" className="ad-input" type="number" min={0} step="any" value={perSeatValue} onChange={(e) => { setPerSeatValue(e.target.value); setPerSeatDirty(true); }} disabled={busy}/>
                <SelectControl aria-label={t("admin.storage.perSeatUnit")} className="ad-input" value={perSeatUnit} onChange={(e) => { setPerSeatUnit(e.target.value as SizeUnit); setPerSeatDirty(true); }} disabled={busy}>
                  <option value="B">B</option>
                  <option value="KB">KB</option>
                  <option value="MB">MB</option>
                  <option value="GB">GB</option>
                  <option value="TB">TB</option>
                </SelectControl>
              </div>
            </div>
            <div className="ad-field">
              <label htmlFor="stg-extra-pool">{t("admin.storage.extraPoolLabel")}</label>
              <div className="stg-amount">
                <input id="stg-extra-pool" className="ad-input" type="number" min={0} step="any" value={extraPoolValue} onChange={(e) => { setExtraPoolValue(e.target.value); setExtraPoolDirty(true); }} disabled={busy}/>
                <SelectControl aria-label={t("admin.storage.extraPoolUnit")} className="ad-input" value={extraPoolUnit} onChange={(e) => { setExtraPoolUnit(e.target.value as SizeUnit); setExtraPoolDirty(true); }} disabled={busy}>
                  <option value="B">B</option>
                  <option value="KB">KB</option>
                  <option value="MB">MB</option>
                  <option value="GB">GB</option>
                  <option value="TB">TB</option>
                </SelectControl>
              </div>
            </div>
            <div className="ad-field">
              <label htmlFor="stg-default-user">{t("admin.storage.defaultUserLabel")}</label>
              <div className="stg-amount">
                <input id="stg-default-user" className="ad-input" type="number" min={0} step="any" placeholder={t("admin.storage.unlimited")} value={defaultUserValue} onChange={(e) => { setDefaultUserValue(e.target.value); setDefaultUserDirty(true); }} disabled={busy}/>
                <SelectControl aria-label={t("admin.storage.defaultUserUnit")} className="ad-input" value={defaultUserUnit} onChange={(e) => { setDefaultUserUnit(e.target.value as SizeUnit); setDefaultUserDirty(true); }} disabled={busy}>
                  <option value="B">B</option>
                  <option value="KB">KB</option>
                  <option value="MB">MB</option>
                  <option value="GB">GB</option>
                  <option value="TB">TB</option>
                </SelectControl>
              </div>
            </div>
            <div className="ad-field">
              <label htmlFor="stg-warn-pct">{t("admin.storage.warningPercentLabel")}</label>
              <input id="stg-warn-pct" className="ad-input" type="number" min={1} max={99} value={warningPercent} onChange={(e) => setWarningPercent(e.target.value)} disabled={busy}/>
            </div>
            <div className="ad-field">
              <label htmlFor="stg-crit-pct">{t("admin.storage.criticalPercentLabel")}</label>
              <input id="stg-crit-pct" className="ad-input" type="number" min={1} max={100} value={criticalPercent} onChange={(e) => setCriticalPercent(e.target.value)} disabled={busy}/>
            </div>
          </div>
          <label className="stg-check-row">
            <input type="checkbox" checked={enforceHardLimit} onChange={(e) => setEnforceHardLimit(e.target.checked)} disabled={busy}/>
            <span>{t("admin.storage.enforceHardLimit")}</span>
          </label>
          <div className="stg-actions" style={{ marginBlockStart: "14px" }}>
            <button type="submit" className="ad-button primary" disabled={busy}>{t("admin.storage.saveSettings")}</button>
            <button type="button" className="ad-button" disabled={busy} onClick={() => void load()}>{t("admin.storage.refresh")}</button>
          </div>
        </form>
      </section>

      <section className="stg-card stg-card-full" aria-labelledby={usersHeadingId}>
        <div className="stg-card-head">
          <h2 id={usersHeadingId}>{t("admin.storage.usersHeading")}</h2>
        </div>
        {users.length === 0
          ? <p className="stg-muted">{t("admin.storage.noUsers")}</p>
          : <div className="stg-scroll">
            <table className="ad-table ad-records" aria-label={t("admin.storage.usersHeading")}>
              <thead>
                <tr>
                  <th>{t("admin.storage.col.user")}</th>
                  <th>{t("admin.storage.app.drive")}</th>
                  <th>{t("admin.storage.app.mail")}</th>
                  <th>{t("admin.storage.app.chat")}</th>
                  <th>{t("admin.storage.app.meet")}</th>
                  <th>{t("admin.storage.col.total")}</th>
                  <th>{t("admin.storage.col.limit")}</th>
                  <th>{t("admin.storage.col.status")}</th>
                  <th>{t("admin.storage.col.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.userId}>
                    <td className="ad-record-title">
                      <div><PersonChip id={user.userId} name={user.name} size={22}/></div>
                      {user.email && <div className="stg-muted">{user.email}</div>}
                    </td>
                    <td data-label={t("admin.storage.app.drive")}>{formatStorageBytes(user.byApp.drive)}</td>
                    <td data-label={t("admin.storage.app.mail")}>{formatStorageBytes(user.byApp.mail)}</td>
                    <td data-label={t("admin.storage.app.chat")}>{formatStorageBytes(user.byApp.chat)}</td>
                    <td data-label={t("admin.storage.app.meet")}>{formatStorageBytes(user.byApp.meet)}</td>
                    <td data-label={t("admin.storage.col.total")}><strong>{formatStorageBytes(user.usedBytes)}</strong></td>
                    <td data-label={t("admin.storage.col.limit")}>{user.effectiveLimitBytes !== null ? formatStorageBytes(user.effectiveLimitBytes) : t("admin.storage.poolShared")}</td>
                    <td className="ad-record-status"><span className={`stg-badge ${user.status}`}>{t(`admin.storage.status.${user.status}`)}</span></td>
                    <td>
                      <button type="button" className="ad-button" onClick={() => openUserEditor(user)}>
                        {t("admin.storage.setLimit")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
      </section>

      <section className="stg-card stg-card-full" aria-labelledby={drivesHeadingId}>
        <div className="stg-card-head">
          <h2 id={drivesHeadingId}>{t("admin.storage.drivesHeading")}</h2>
        </div>
        {drives.length === 0
          ? <p className="stg-muted">{t("admin.storage.noDrives")}</p>
          : <div className="stg-scroll">
            <table className="ad-table ad-records" aria-label={t("admin.storage.drivesHeading")}>
              <thead>
                <tr>
                  <th>{t("admin.storage.col.drive")}</th>
                  <th>{t("admin.storage.col.files")}</th>
                  <th>{t("admin.storage.col.trash")}</th>
                  <th>{t("admin.storage.col.total")}</th>
                  <th>{t("admin.storage.col.limit")}</th>
                  <th>{t("admin.storage.col.status")}</th>
                  <th>{t("admin.storage.col.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {drives.map((drive) => (
                  <tr key={drive.driveId}>
                    <td className="ad-record-title">{drive.name}</td>
                    <td data-label={t("admin.storage.col.files")}>{drive.fileCount}</td>
                    <td data-label={t("admin.storage.col.trash")}>{formatStorageBytes(drive.trashedBytes)}</td>
                    <td data-label={t("admin.storage.col.total")}><strong>{formatStorageBytes(drive.usedBytes)}</strong></td>
                    <td data-label={t("admin.storage.col.limit")}>{drive.limitBytes !== null ? formatStorageBytes(drive.limitBytes) : t("admin.storage.poolShared")}</td>
                    <td className="ad-record-status"><span className={`stg-badge ${drive.status}`}>{t(`admin.storage.status.${drive.status}`)}</span></td>
                    <td>
                      <button type="button" className="ad-button" onClick={() => openDriveEditor(drive)}>
                        {t("admin.storage.setLimit")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
      </section>

      <section className="stg-card stg-card-full" aria-labelledby={cleanupHeadingId}>
        <div className="stg-card-head">
          <h2 id={cleanupHeadingId}>{t("admin.storage.cleanupHeading")}</h2>
        </div>
        <div className="stg-cleanup-kpis">
          <div className="stg-kpi">
            <span className="stg-muted">{t("admin.storage.reclaimable")}</span>
            <strong>{formatStorageBytes(overview.cleanup.totalReclaimableBytes)}</strong>
          </div>
          <div className="stg-kpi">
            <span className="stg-muted">{t("admin.storage.trashItems", { count: String(overview.cleanup.trashedCount) })}</span>
            <strong>{formatStorageBytes(overview.cleanup.trashedBytes)}</strong>
          </div>
          <div className="stg-kpi">
            <span className="stg-muted">{t("admin.storage.draftItems", { count: String(overview.cleanup.draftsCount) })}</span>
            <strong>{formatStorageBytes(overview.cleanup.draftsBytes)}</strong>
          </div>
        </div>
        {overview.cleanup.largestFiles.length === 0
          ? <p className="stg-muted">{t("admin.storage.noLargestFiles")}</p>
          : <div className="stg-scroll">
            <table className="ad-table ad-records" aria-label={t("admin.storage.largestFilesHeading")}>
              <thead>
                <tr>
                  <th>{t("admin.storage.col.file")}</th>
                  <th>{t("admin.storage.col.owner")}</th>
                  <th>{t("admin.storage.col.size")}</th>
                  <th>{t("admin.storage.col.recommendation")}</th>
                </tr>
              </thead>
              <tbody>
                {overview.cleanup.largestFiles.map((item) => (
                  <tr key={item.id}>
                    <td className="ad-record-title">{item.name}</td>
                    <td data-label={t("admin.storage.col.owner")}>{item.ownerId ? <PersonChip id={item.ownerId} name={item.ownerName} size={22}/> : "—"}</td>
                    <td data-label={t("admin.storage.col.size")}><strong>{formatStorageBytes(item.bytes)}</strong></td>
                    <td className="stg-muted">{item.recommendation}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
      </section>
    </>}

    {(editingUser || editingDrive) && (
      <Dialog
        title={editingUser
          ? t("admin.storage.editUserLimitTitle", { name: editingUser.name })
          : t("admin.storage.editDriveLimitTitle", { name: editingDrive!.name })}
        onClose={() => { setEditingUser(undefined); setEditingDrive(undefined); setDialogFailure(""); }}
      >
        <form className="ad-edit" onSubmit={(event) => void saveOverride(event)}>
          {dialogFailure && <p className="ad-message" role="alert">{dialogFailure}</p>}
          <div className="ad-field">
            <label htmlFor="stg-override-val">{t("admin.storage.overrideLimitLabel")}</label>
            <div className="stg-amount">
              <input
                id="stg-override-val"
                className="ad-input"
                type="number"
                min={0}
                step="any"
                placeholder={t("admin.storage.unlimited")}
                value={overrideValue}
                onChange={(e) => setOverrideValue(e.target.value)}
                disabled={busy}
              />
              <SelectControl aria-label={t("admin.storage.overrideUnit")} className="ad-input" value={overrideUnit} onChange={(e) => setOverrideUnit(e.target.value as SizeUnit)} disabled={busy}>
                <option value="B">B</option>
                <option value="KB">KB</option>
                <option value="MB">MB</option>
                <option value="GB">GB</option>
                <option value="TB">TB</option>
              </SelectControl>
            </div>
            <p className="stg-muted">{t("admin.storage.overrideBlankHint")}</p>
          </div>
          <div className="ad-field">
            <label htmlFor="stg-override-note">{t("admin.storage.overrideNoteLabel")}</label>
            <input id="stg-override-note" className="ad-input" type="text" value={overrideNote} onChange={(e) => setOverrideNote(e.target.value)} disabled={busy}/>
          </div>
          <div className="stg-dialog-actions">
            <button type="button" className="ad-button" onClick={() => { setEditingUser(undefined); setEditingDrive(undefined); setDialogFailure(""); }}>{t("admin.storage.cancel")}</button>
            <button type="submit" className="ad-button primary" disabled={busy}>{t("admin.storage.saveLimit")}</button>
          </div>
        </form>
      </Dialog>
    )}
  </>;
}
