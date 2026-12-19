import { displayDate } from "@open-workspace/client-core/model";
import { useEffect, useState, type FormEvent } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { AccessReason, ExplainedAction, PersonAccessExplanation } from "@open-workspace/core/operations";

/*
 * Security › Why can or cannot (EN3; ENT-045): for a person and a file of the organization, whether they may open,
 * change, download or share it, and every reason, as `admin.access.explain` answers; the command line asks the same
 * with `ows admin access explain --user <id> --file <id>`. It follows the Admin console's layout already
 * recorded and the reasons Drive's "Manage access" gives (docs/ui/admin.md, "Operations"); no Google page was measured
 * while it was built.
 */

interface Member { userId: string; name: string; email?: string; state?: string }

const ACTIONS: ExplainedAction[] = ["open", "change", "download", "share"];

/** The file's id from what was typed: an id, or a link to it (`/d/<id>`, `#/open/<id>`). */
function fileOf(value: string) {
  const text = value.trim();
  const found = /(?:\/d\/|#\/open\/|[?&]id=)([A-Za-z0-9_-]{1,80})/.exec(text);
  return found ? found[1]! : text;
}

function Reason({ reason }: { reason: AccessReason }) {
  const t = useT();
  const locale = useLocale();
  const mark = reason.allows === true ? "allows" : reason.allows === false ? "refuses" : "informs";
  return <li className={`ad-reason ${mark}`}>
    <span className={`ad-status${reason.allows === false ? " refused" : ""}`}>{t(`admin.access.kind.${reason.kind}`)}</span>{" "}
    {reason.message}
    {reason.at !== undefined && <span className="ad-hint"> {displayDate(reason.at, locale, { dateStyle: "medium", timeStyle: "short" })}</span>}
  </li>;
}

export default function WhyCanOrCannot() {
  const t = useT();
  const [members, setMembers] = useState<Member[]>();
  const [user, setUser] = useState("");
  const [file, setFile] = useState("");
  const [answer, setAnswer] = useState<PersonAccessExplanation>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    capability<Member[]>("organization.member.list", {}).then(setMembers, () => setMembers([]));
  }, []);

  async function explain(event: FormEvent) {
    event.preventDefault();
    setFailure("");
    setAnswer(undefined);
    setBusy(true);
    try {
      setAnswer(await capability<PersonAccessExplanation>("admin.access.explain", { user, file: fileOf(file) }));
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <h1>{t("admin.access.title")}</h1>
    <p className="ad-lead">{t("admin.access.lead")}</p>
    {!members && <LoadingBar label={t("admin.loading")}/>}
    <form className="ad-filters" aria-label={t("admin.access.ask")} onSubmit={(event) => void explain(event)}>
      <label className="ad-field">{t("admin.access.person")}
        <SelectControl className="ad-input" aria-label={t("admin.access.person")} required value={user} onChange={(event) => setUser(event.target.value)}>
          <option value="">{t("admin.access.choosePerson")}</option>
          {members?.map((member) => <option key={member.userId} value={member.userId}>{member.name}{member.email ? ` (${member.email})` : ""}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field">{t("admin.access.file")}
        <input className="ad-input" aria-label={t("admin.access.file")} required placeholder={t("admin.access.fileHint")} value={file} onChange={(event) => setFile(event.target.value)}/>
      </label>
      <button type="submit" className="ad-button primary" disabled={busy || !user || !file.trim()}>{t("admin.access.explain")}</button>
    </form>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {answer && <section className="ad-section" aria-labelledby="ac-answer">
      <h2 id="ac-answer">{t("admin.access.answer", { person: answer.person.name ?? answer.person.id })}</h2>
      <p className="ad-message">{answer.role ? t(answer.owner ? "admin.access.owner" : "admin.access.role", { role: answer.role }) : t("admin.access.noRole")}</p>
      <table className="ad-table" aria-label={t("admin.access.actions")}>
        <thead><tr><th>{t("admin.access.action")}</th><th>{t("admin.access.allowed")}</th><th>{t("admin.access.reasons")}</th></tr></thead>
        <tbody>{ACTIONS.map((action) => {
          const entry = answer.actions[action];
          return <tr key={action}>
            <th scope="row">{t(`admin.access.action.${action}`)}</th>
            <td><span className={`ad-status${entry.allowed ? "" : " refused"}`}>{entry.allowed ? t("admin.access.yes") : t("admin.access.no")}</span></td>
            <td><ul className="ad-reasons">{entry.reasons.map((reason, index) => <Reason key={index} reason={reason}/>)}</ul></td>
          </tr>;
        })}</tbody>
      </table>
      <h3>{t("admin.access.settings")}</h3>
      <table className="ad-table" aria-label={t("admin.access.settings")}>
        <thead><tr><th>{t("admin.access.setting")}</th><th>{t("admin.access.value")}</th><th>{t("admin.access.from")}</th></tr></thead>
        <tbody>{answer.settings.map((setting) => <tr key={setting.key}>
          <td><code className="ad-code">{setting.key}</code></td><td>{setting.value}</td>
          <td>{setting.from}{setting.where ? ` (${setting.where})` : ""}{setting.locked ? ` · ${t("admin.access.locked")}` : ""}</td>
        </tr>)}</tbody>
      </table>
      <h3>{t("admin.access.protection")}</h3>
      {answer.more.length ? <ul className="ad-reasons">{answer.more.map((reason, index) => <Reason key={index} reason={reason}/>)}</ul>
        : <p className="ad-message">{t("admin.access.noProtection")}</p>}
      <h3>{t("admin.access.revocations")}</h3>
      {answer.revocations.length ? <ul className="ad-reasons">{answer.revocations.map((reason, index) => <Reason key={index} reason={reason}/>)}</ul>
        : <p className="ad-message">{t("admin.access.noRevocations")}</p>}
    </section>}
  </>;
}
