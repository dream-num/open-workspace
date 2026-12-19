import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import type { BrowserView, ProtectedPlace } from "@open-workspace/core/protection";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./admin-files.css";
import "./team-drive.css";

interface Listed { id: string; name: string; kind: string }

/**
 * Security › Protected files (EN2; ENT-020, ENT-021, ENT-026, EAT-12), after the console's Context-Aware Access (access
 * levels assigned to apps) and Devices › Endpoints (approving a device): the protected Team Drives, folders and files
 * with their setting, protecting another, and the browsers waiting for approval and approved, each approved,
 * declined or revoked. An administrator sees everything; a Team Drive's manager, who reaches this page from Drive,
 * only her Drives. The capabilities decide either way.
 */
export default function AdminProtected() {
  const t = useT();
  const locale = useLocale();
  const [places, setPlaces] = useState<ProtectedPlace[]>();
  const [browsers, setBrowsers] = useState<BrowserView[]>();
  const [files, setFiles] = useState<Listed[]>([]);
  const [chosen, setChosen] = useState("");
  const [setting, setSetting] = useState({ approvers: "managers", reverifyHours: 16, exportVerify: true, approvalDays: 90 });
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [protectedPlaces, waiting, listed] = await Promise.all([
        callCapability<{ places: ProtectedPlace[] }>("authorization.protection.list"),
        callCapability<{ browsers: BrowserView[] }>("authorization.approval.list"),
        callCapability<Listed[]>("drive.file.list").catch(() => [] as Listed[]),
      ]);
      setPlaces(protectedPlaces.places);
      setBrowsers(waiting.browsers);
      setFiles(listed.filter((file) => file.kind === "project" || file.kind === "folder" || file.kind === "sheet"));
    } catch (error) {
      setFailure(errorText(error));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function attempt(work: () => Promise<unknown>) {
    setFailure("");
    setBusy(true);
    try { await work(); await load(); } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  }
  const nameOf = (id: string) => files.find((file) => file.id === id)?.name ?? id;
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium", timeStyle: "short" });
  const title = t("drive.protected.title");

  return <div className="td-admin">
    <h1>{title}</h1>
    <p className="ad-lead">{t("drive.protected.lead")}</p>
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}

    <section className="ad-section" aria-labelledby="protected-places">
      <h2 id="protected-places">{t("drive.protected.places")}</h2>
      <form className="ad-filters td-form td-protect-form" onSubmit={(event) => {
        event.preventDefault();
        if (chosen) void attempt(() => callCapability("authorization.protection.set", { resource: { type: FILE_RESOURCE_TYPE, id: chosen }, ...setting }));
      }}>
        <label className="ad-field">{t("drive.protected.place")}
          <SelectControl className="ad-input" aria-label={t("drive.protected.place")} value={chosen} onChange={(event) => setChosen(event.target.value)}>
            <option value="">{t("drive.protected.choose")}</option>
            {files.map((file) => <option key={file.id} value={file.id}>{file.name}</option>)}
          </SelectControl>
        </label>
        <label className="ad-field td-protect-approvers">{t("drive.protected.approvers")}
          <SelectControl className="ad-input" aria-label={t("drive.protected.approvers")} value={setting.approvers} onChange={(event) => setSetting({ ...setting, approvers: event.target.value })}>
            <option value="managers">{t("drive.protected.approvers.managers")}</option>
            <option value="administrators">{t("drive.protected.approvers.administrators")}</option>
          </SelectControl>
        </label>
        <label className="ad-field td-protect-num">{t("drive.protected.reverifyHours")}
          <input className="ad-input" aria-label={t("drive.protected.reverifyHours")} type="number" min={1} max={24} value={setting.reverifyHours}
            onChange={(event) => setSetting({ ...setting, reverifyHours: Number(event.target.value) })}/>
        </label>
        <label className="ad-field td-protect-num">{t("drive.protected.approvalDays")}
          <input className="ad-input" aria-label={t("drive.protected.approvalDays")} type="number" min={1} max={365} value={setting.approvalDays}
            onChange={(event) => setSetting({ ...setting, approvalDays: Number(event.target.value) })}/>
        </label>
        <label className="ad-switch"><input type="checkbox" checked={setting.exportVerify}
          onChange={(event) => setSetting({ ...setting, exportVerify: event.target.checked })}/>{t("drive.protected.exportVerify")}</label>
        <button className="ad-button primary" type="submit" disabled={busy || !chosen}>{t("drive.protected.protect")}</button>
      </form>
      {!places && !failure && <LoadingBar label={t("drive.protected.loading")}/>}
      {places && !places.length && <p className="ad-message">{t("drive.protected.nonePlaces")}</p>}
      {places && places.length > 0 && <div className="td-table-wrap"><table className="ad-table" aria-label={t("drive.protected.places")}>
        <thead><tr><th scope="col">{t("drive.adminFiles.name")}</th><th scope="col">{t("drive.protected.approvers")}</th>
          <th scope="col">{t("drive.protected.reverifyHours")}</th><th scope="col">{t("drive.protected.approvalDays")}</th><th scope="col"><span className="ad-hint">{t("drive.protected.actions")}</span></th></tr></thead>
        <tbody>{places.map((place) => <tr key={place.id}>
          <td>{nameOf(place.id)}</td>
          <td>{t(`drive.protected.approvers.${place.approvers}`)}</td>
          <td>{place.reverifyHours}</td>
          <td>{place.approvalDays}</td>
          <td><button className="ad-button" type="button" disabled={busy} aria-label={t("drive.protected.removeOf", { name: nameOf(place.id) })}
            onClick={() => void attempt(() => callCapability("authorization.protection.remove", { resource: { type: place.type, id: place.id } }))}>{t("drive.protected.remove")}</button></td>
        </tr>)}</tbody>
      </table></div>}
    </section>

    <section aria-labelledby="protected-browsers">
      <h2 id="protected-browsers">{t("drive.protected.browsers")}</h2>
      {browsers && !browsers.length && <p className="ad-message">{t("drive.protected.noneBrowsers")}</p>}
      {browsers && browsers.length > 0 && <div className="td-table-wrap"><table className="ad-table" aria-label={t("drive.protected.browsers")}>
        <thead><tr><th scope="col">{t("drive.protected.person")}</th><th scope="col">{t("drive.protected.browser")}</th>
          <th scope="col">{t("drive.protected.places")}</th><th scope="col"><span className="ad-hint">{t("drive.protected.actions")}</span></th></tr></thead>
        <tbody>{browsers.map((entry) => {
          const waiting = entry.approvals.some((approval) => approval.state === "pending");
          const label = `${entry.userName ?? entry.user}, ${entry.name} · ${entry.system}`;
          return <tr key={`${entry.user}:${entry.key}`}>
            <td>{entry.userName ?? entry.user}</td>
            <td>{entry.name} · {entry.system}<div className="ad-hint">{entry.hardware ? t("drive.protected.hardware") : t("drive.protected.software")} · {t("drive.protected.asked", { date: date(entry.createdAt) })}</div></td>
            <td>{entry.approvals.map((approval) => <div key={approval.id}>{nameOf(approval.place.id)}: {t(`drive.protected.state.${approval.state}`)}
              {approval.expiresAt ? <span className="ad-hint"> {t("drive.protected.until", { date: date(approval.expiresAt) })}</span> : null}</div>)}</td>
            <td>
              {waiting && <button className="ad-button" type="button" disabled={busy} aria-label={t("drive.protected.approveOf", { name: label })}
                onClick={() => void attempt(() => callCapability("authorization.approval.approve", { key: entry.key, user: entry.user }))}>{t("drive.protected.approve")}</button>}
              {waiting && <button className="ad-button" type="button" disabled={busy} aria-label={t("drive.protected.declineOf", { name: label })}
                onClick={() => void attempt(() => callCapability("authorization.approval.decline", { key: entry.key, user: entry.user }))}>{t("drive.protected.decline")}</button>}
              <button className="ad-button" type="button" disabled={busy} aria-label={t("drive.protected.revokeOf", { name: label })}
                onClick={() => void attempt(() => callCapability("authorization.approval.revoke", { key: entry.key, user: entry.user }))}>{t("drive.protected.revoke")}</button>
            </td>
          </tr>;
        })}</tbody>
      </table></div>}
    </section>
  </div>;
}
