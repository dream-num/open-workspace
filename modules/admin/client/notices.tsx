import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { NoticeChannel, NoticeView } from "@open-workspace/core/notification";
import "./mail.css";

/*
 * Directory › Notices (K3, the owner's decision of 2026-11-25): an administrator writes a notice once, for everyone
 * in the organization, a group or one person, chooses where it shows (the bell, phones, mail) and sends it; each
 * person gets it within words of their own language. Below, the notices sent, newest first, with how far each got.
 * The notifications module has the capabilities that send and list notices; the people and the groups are the
 * directory's.
 */

interface Member { userId: string; name: string; email?: string; role: string; state: string }
interface Group { id: string; name: string }
type Kind = "organization" | "group" | "person";
const CHANNELS: NoticeChannel[] = ["bell", "push", "mail"];

/** Directory › Notices. */
export default function Notices() {
  const t = useT();
  const locale = useLocale();
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [notices, setNotices] = useState<NoticeView[]>();
  const [kind, setKind] = useState<Kind>("organization");
  const [target, setTarget] = useState("");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [channels, setChannels] = useState<NoticeChannel[]>(["bell"]);
  const [urgent, setUrgent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [said, setSaid] = useState("");
  const when = (at: number) => displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" });

  const load = useCallback(() => capability<{ notices: NoticeView[] }>("notifications.notice.list", { limit: 50 })
    .then((answer) => setNotices(answer.notices), (error: unknown) => setFailure(errorText(error))), []);
  useEffect(() => {
    void load();
    void capability<Member[]>("organization.member.list").then((found) => setMembers(found.filter((member) => member.state === "active")), () => undefined);
    void capability<Group[]>("organization.group.list").then(setGroups, () => undefined);
  }, [load]);
  // A notice still being sent is looked at again until it is.
  useEffect(() => {
    if (!notices?.some((notice) => notice.state === "sending")) return;
    const timer = window.setTimeout(() => void load(), 1_500);
    return () => window.clearTimeout(timer);
  }, [notices, load]);

  const toggle = (channel: NoticeChannel, on: boolean) => setChannels((current) => on ? CHANNELS.filter((entry) => entry === channel || current.includes(entry)) : current.filter((entry) => entry !== channel));
  const ready = title.trim() && text.trim() && channels.length && (kind === "organization" || target);

  async function send(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setSaid("");
    setFailure("");
    try {
      await capability("notifications.notice.send", {
        audience: kind === "organization" ? { kind } : { kind, id: target }, title: title.trim(), text: text.trim(), channels, ...(urgent ? { urgency: "high" } : {}),
      });
      setSaid(t("admin.notices.sent"));
      setTitle("");
      setText("");
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const audience = (notice: NoticeView) => notice.audience.kind === "organization" ? t("admin.notices.everyone")
    : t(`admin.notices.audience.${notice.audience.kind}`, { name: notice.audience.name ?? notice.audience.id });
  return <>
    <h1>{t("admin.notices.title")}</h1>
    <p className="ad-lead">{t("admin.notices.lead")}</p>
    <form className="om-form" aria-label={t("admin.notices.write")} onSubmit={(event) => void send(event)}>
      <fieldset>
        <legend>{t("admin.notices.to")}</legend>
        {(["organization", "group", "person"] as const).map((entry) => <label key={entry} className="ad-switch">
          <input type="radio" name="notice-audience" checked={kind === entry} onChange={() => { setKind(entry); setTarget(""); }}/>
          {t(`admin.notices.kind.${entry}`)}
        </label>)}
      </fieldset>
      {kind === "group" && <label className="ad-field">{t("admin.notices.group")}
        <SelectControl className="ad-input" required value={target} onChange={(event) => setTarget(event.target.value)}>
          <option value="">{t("admin.notices.chooseGroup")}</option>
          {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        </SelectControl>
      </label>}
      {kind === "person" && <label className="ad-field">{t("admin.notices.person")}
        <SelectControl className="ad-input" required value={target} onChange={(event) => setTarget(event.target.value)}>
          <option value="">{t("admin.notices.choosePerson")}</option>
          {members.map((member) => <option key={member.userId} value={member.userId}>{member.name}{member.email ? ` (${member.email})` : ""}</option>)}
        </SelectControl>
      </label>}
      <label className="ad-field">{t("admin.notices.subject")}
        <input className="ad-input" required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)}/>
      </label>
      <label className="ad-field">{t("admin.notices.text")}
        <textarea className="ad-input" required maxLength={5000} value={text} onChange={(event) => setText(event.target.value)}/>
      </label>
      <p className="ad-hint">{t("admin.notices.language")}</p>
      <fieldset>
        <legend>{t("admin.notices.where")}</legend>
        {CHANNELS.map((channel) => <label key={channel} className="ad-switch">
          <input type="checkbox" checked={channels.includes(channel)} onChange={(event) => toggle(channel, event.target.checked)}/>
          {t(`admin.notices.channel.${channel}`)}
        </label>)}
      </fieldset>
      {channels.includes("mail") && <p className="ad-hint">{t("admin.notices.mailNote")} <a href="#/admin/p/outbound.settings">{t("admin.notices.mailSettings")}</a></p>}
      <label className="ad-switch"><input type="checkbox" checked={urgent} onChange={(event) => setUrgent(event.target.checked)}/>{t("admin.notices.urgent")}</label>
      <div className="om-actions"><button type="submit" className="ad-button primary" disabled={busy || !ready}>{t("admin.notices.send")}</button></div>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      {said && <p className="ad-message" role="status">{said}</p>}
    </form>

    <section className="ad-section" aria-labelledby="nt-sent">
      <h2 id="nt-sent">{t("admin.notices.list")}</h2>
      {!notices && <LoadingBar label={t("admin.loading")}/>}
      {notices && !notices.length && <p className="ad-message">{t("admin.notices.none")}</p>}
      {notices && notices.length > 0 && <table className="ad-table ad-records" aria-labelledby="nt-sent">
        <thead><tr>
          <th>{t("admin.notices.subject")}</th><th>{t("admin.notices.to")}</th><th>{t("admin.notices.where")}</th>
          <th>{t("admin.notices.by")}</th><th>{t("admin.notices.when")}</th><th>{t("admin.notices.state")}</th>
        </tr></thead>
        <tbody>{notices.map((notice) => <tr key={notice.id}>
          <td className="ad-record-title">{notice.title}{notice.urgency === "high" && <p className="ad-hint">{t("admin.notices.urgent")}</p>}</td>
          <td data-label={t("admin.notices.to")}>{audience(notice)}</td>
          <td data-label={t("admin.notices.where")}>{notice.channels.map((channel) => t(`admin.notices.channel.${channel}`)).join(", ")}</td>
          <td data-label={t("admin.notices.by")}><PersonChip id={notice.author.id} name={notice.author.name} size={22}/></td>
          <td data-label={t("admin.notices.when")}>{when(notice.createdAt)}</td>
          <td className="ad-record-status">
            <span className={`ad-status${notice.state === "sent" ? "" : notice.state === "failed" ? " refused" : " task-running"}`}>
              {notice.state === "sent" ? t("admin.notices.state.sent", { count: notice.recipients ?? 0 }) : t(`admin.notices.state.${notice.state}`)}
            </span>
            {notice.detail && <p className="ad-hint">{notice.detail}</p>}
          </td>
        </tr>)}</tbody>
      </table>}
    </section>
  </>;
}
