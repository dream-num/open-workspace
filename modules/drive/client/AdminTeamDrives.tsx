import { useEffect, useState } from "react";
import type { CreationPolicy } from "@open-workspace/core/document-management";
import { useSession } from "@open-workspace/client-core/account";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Plus } from "@open-workspace/client-core/ui/icons";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { byName, nameFilter } from "@open-workspace/client-core/names";
import { newSharedDriveRoute } from "./pages";
import { TeamDrivePanel, type TeamDriveView } from "./TeamDrive";
import "./admin-files.css";

export default function AdminTeamDrives() {
  const t = useT();
  const locale = useLocale();
  const session = useSession();
  const [creationAllowed, setCreationAllowed] = useState<boolean | null>();
  const principal = session?.principal;
  const writable = principal?.workspace && principal.workspace.role !== "guest" && principal.scopes.includes("write");
  const [drives, setDrives] = useState<TeamDriveView[]>();
  const [selected, setSelected] = useState<TeamDriveView>();
  const [query, setQuery] = useState("");
  const [withoutManagers, setWithoutManagers] = useState(false);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    let live = true;
    callCapability<CreationPolicy>("drive.policy.creation.get").then(
      policy => { if (live) setCreationAllowed(policy.allowSharedDriveCreation); },
      () => { if (live) setCreationAllowed(null); },
    );
    callCapability<TeamDriveView[]>("drive.admin.drive.list").then((answer) => { if (live) setDrives(answer); }, (error: unknown) => {
      if (live) setFailure(errorText(error));
    });
    return () => { live = false; };
  }, []);

  function changed(drive: TeamDriveView) {
    setSelected((current) => current?.id === drive.id ? drive : current);
    setDrives((current) => current?.map((entry) => entry.id === drive.id ? drive : entry));
  }

  const nameOf = (drive: TeamDriveView) => drive.name.trim() ? drive.name : t("drive.teamDrives.unnamed");
  if (selected) return <div className="td-admin">
    <button className="ad-button df-back" type="button" onClick={() => setSelected(undefined)}>{t("drive.teamDrives.back")}</button>
    <h1>{nameOf(selected)}</h1>
    {selected.trashedAt && <p className="ad-lead">{t("drive.adminFiles.inTrash")}</p>}
    <TeamDrivePanel key={selected.id} id={selected.id} administration onChanged={changed}/>
  </div>;

  const title = t("drive.teamDrives.title");
  const matches = nameFilter(query, locale);
  const shown = drives?.filter((drive) => matches(drive.name)
    && (!withoutManagers || !drive.members?.some(({ role, inactive }) => role === "manager" && !inactive)))
    .sort(byName(locale));

  return <div className="td-admin">
    <div className="td-admin-heading">
      <h1>{title}</h1>
      {writable && creationAllowed && <a className="ad-button primary" href={`#${newSharedDriveRoute}`}>
        <Plus size={18}/>{t("drive.teamDrives.createInDrive")}
      </a>}
      {writable && creationAllowed === false && <span className="ad-hint">{t("drive.teamDrives.creationOff")}</span>}
      {writable && creationAllowed === null && <a className="ad-button" href="#/shared-drives">{t("drive.page.projects")}</a>}
    </div>
    <div className="ad-filters td-form td-filter-row">
      <input className="ad-input" aria-label={t("drive.adminFiles.name")} placeholder={t("drive.adminFiles.name")} type="search"
        value={query} onChange={(event) => setQuery(event.target.value)}/>
      <label className="ad-switch"><input type="checkbox" checked={withoutManagers}
        onChange={(event) => setWithoutManagers(event.target.checked)}/>{t("drive.teamDrives.noManagers")}</label>
    </div>
    {failure && <p className="ad-error" role="alert">{t(failure)}</p>}
    {!failure && !shown && <LoadingBar label={t("drive.teamDrives.loadingList")}/>}
    {shown && !shown.length && <p className="ad-message">{t("drive.teamDrives.noMatching")}</p>}
    {shown && shown.length > 0 && <div className="ad-scroll">
      <table className="ad-table" aria-label={title}>
        <thead><tr><th scope="col">{t("drive.adminFiles.name")}</th><th scope="col">{t("drive.teamDrives.managers")}</th>
          <th scope="col">{t("drive.teamDrives.members")}</th></tr></thead>
        <tbody>{shown.map((drive) => {
          const active = (drive.members ?? []).filter(({ inactive }) => !inactive);
          const managers = active.filter(({ role }) => role === "manager");
          return <tr key={drive.id}>
            <td><button className="df-link" type="button" onClick={() => setSelected(drive)}>{nameOf(drive)}</button>
              {drive.trashedAt && <div className="ad-hint">{t("drive.adminFiles.inTrash")}</div>}</td>
            <td>{managers.length ? managers.map(({ userId, name }) => name || userId).join(", ") : t("drive.teamDrives.noManagers")}</td>
            <td>{active.length}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </div>;
}
