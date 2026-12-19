import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { MailSenderView, SenderRecord } from "@open-workspace/core/notification";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import "./regions.css";
import "./mail.css";

/*
 * Apps › Workspace mail (K3, the owner's decision of 2026-11-25): how the mail the workspace sends of its own accord
 * leaves, whether it does, and what the organization's domain needs for it. The state comes from `outbound.sender.get`:
 * not configured with the reason, ready, or the last failure with what the server said. A test message is queued as
 * any message is. Below it, a guide in steps, as Google Workspace's admin help explains sending from one's own domain:
 * verify the domain first, then publish SPF, DKIM and DMARC, with the values the chosen route knows. The module's
 * settings, where the route, the sender and the relay are changed, are drawn by the console under this page.
 */

const DOMAINS_PAGE = "#/admin/p/organization.domains";

function Record({ record }: { record: SenderRecord }) {
  const t = useT();
  return <tr>
    <th scope="row">{t(`admin.mail.record.${record.purpose}`)}</th>
    <td><code className="ad-code">{record.type}</code></td>
    <td><code className="ad-code">{record.name}</code></td>
    <td>{record.value ? <code className="ad-code">{record.value}</code> : <span className="ad-hint">{t(`admin.mail.record.unknown.${record.purpose}`)}</span>}</td>
  </tr>;
}

/** Apps › Workspace mail. */
export default function WorkspaceMail() {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const [view, setView] = useState<MailSenderView>();
  const [failure, setFailure] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const when = (at: number) => displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" });

  const load = useCallback(() => capability<MailSenderView>("outbound.sender.get")
    .then((answer) => { setView(answer); setFailure(""); }, (error: unknown) => setFailure(errorText(error))), []);
  useEffect(() => void load(), [load]);
  useEffect(() => { if (!to && who?.principal?.user.email) setTo(who.principal.user.email); }, [who, to]);

  async function test(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setSaid("");
    try {
      await capability("outbound.message.test", { to: to.trim() });
      setSaid(t("admin.mail.test.queued"));
      // The task leaves at once in the background: look again shortly for what became of it.
      window.setTimeout(() => void load(), 2_000);
    } catch (error) {
      setSaid(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const records = view?.records ?? [];
  const purpose = (name: SenderRecord["purpose"]) => records.filter((record) => record.purpose === name);
  return <>
    <h1>{t("admin.mail.title")}</h1>
    <p className="ad-lead">{t("admin.mail.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!view && !failure && <LoadingBar label={t("admin.loading")}/>}
    {view && <>
      <section className="ad-section" aria-labelledby="om-state">
        <h2 id="om-state">{t("admin.mail.state")}</h2>
        <table className="ad-table rg-facts" aria-labelledby="om-state">
          <tbody>
            <tr><th scope="row">{t("admin.mail.state")}</th><td>
              <span className={`ad-status${view.state === "ready" ? "" : view.state === "failing" ? " refused" : " planned"}`}>{t(`admin.mail.state.${view.state}`)}</span>
              {view.reason && <p className="ad-hint">{view.reason}</p>}
            </td></tr>
            <tr><th scope="row">{t("admin.mail.route")}</th><td>{t(`admin.mail.route.${view.route}`, { host: view.smtp.host ?? "", port: view.smtp.port })}</td></tr>
            <tr><th scope="row">{t("admin.mail.from")}</th><td>
              {view.from ? <>{view.from.name} <code className="ad-code">&lt;{view.from.address}&gt;</code>
                <p className="ad-hint">{t(view.from.addressFrom === "domain" ? "admin.mail.from.domain" : "admin.mail.from.setting")}</p>
                {!view.verified && <p className="ad-hint">{t("admin.mail.from.unverified")}</p>}</>
                : t("admin.mail.from.none")}
            </td></tr>
            <tr><th scope="row">{t("admin.mail.lastSent")}</th><td>{view.lastSent ? when(view.lastSent) : t("admin.mail.never")}</td></tr>
            <tr><th scope="row">{t("admin.mail.lastFailure")}</th><td>{view.lastFailure
              ? <>{when(view.lastFailure.at)}<p className="ad-hint">{view.lastFailure.reason}</p></> : t("admin.mail.none")}</td></tr>
          </tbody>
        </table>
        <form className="ad-filters" aria-label={t("admin.mail.test")} onSubmit={(event) => void test(event)}>
          <label className="ad-field">{t("admin.mail.test.to")}
            <input className="ad-input" type="email" required maxLength={320} value={to} onChange={(event) => setTo(event.target.value)}/>
          </label>
          <button type="submit" className="ad-button primary" disabled={busy || !to.trim() || view.state === "not_configured"}>{t("admin.mail.test.send")}</button>
          <button type="button" className="ad-button" onClick={() => void load()}>{t("admin.mail.again")}</button>
        </form>
        {view.state === "not_configured" && <p className="ad-hint">{t("admin.mail.test.needsRoute")}</p>}
        {said && <p className="ad-message" role="status">{said}</p>}
      </section>

      <section className="ad-section" aria-labelledby="om-guide">
        <h2 id="om-guide">{t("admin.mail.guide")}</h2>
        <p className="ad-message">{t("admin.mail.guide.lead")}</p>
        <ol className="om-steps">
          <li>
            <h3>{t("admin.mail.step.verify")}</h3>
            <p className="ad-message">{t("admin.mail.step.verify.text")}</p>
            <p className="ad-message">{view.domains.length
              ? t("admin.mail.step.verify.done", { domains: view.domains.join(", "), primary: view.domains[0] })
              : t("admin.mail.step.verify.none")}</p>
            <p><a className="ad-button" href={DOMAINS_PAGE}>{t("admin.mail.step.verify.open")}</a></p>
          </li>
          <li>
            <h3>{t("admin.mail.step.route")}</h3>
            <p className="ad-message">{t("admin.mail.step.route.text")}</p>
            <p className="ad-message">{view.server.offered
              ? (view.server.ready ? t("admin.mail.server.ready", { host: view.server.host ?? "" }) : t("admin.mail.server.notReady", { reason: view.server.reason ?? "" }))
              : t("admin.mail.server.none")}</p>
            <p className="ad-hint">{t("admin.mail.step.route.relay")}</p>
          </li>
          <li>
            <h3>{t("admin.mail.step.spf")}</h3>
            <p className="ad-message">{t("admin.mail.step.spf.text")}</p>
          </li>
          <li>
            <h3>{t("admin.mail.step.dkim")}</h3>
            <p className="ad-message">{t("admin.mail.step.dkim.text")}</p>
          </li>
          <li>
            <h3>{t("admin.mail.step.dmarc")}</h3>
            <p className="ad-message">{t("admin.mail.step.dmarc.text")}</p>
          </li>
          <li>
            <h3>{t("admin.mail.step.test")}</h3>
            <p className="ad-message">{t("admin.mail.step.test.text")}</p>
          </li>
        </ol>
        {records.length ? <table className="ad-table" aria-label={t("admin.mail.records")}>
          <thead><tr><th>{t("admin.mail.record")}</th><th>{t("admin.mail.record.type")}</th><th>{t("admin.mail.record.host")}</th><th>{t("admin.mail.record.value")}</th></tr></thead>
          <tbody>{[...purpose("spf"), ...purpose("dkim"), ...purpose("dmarc")].map((record) => <Record key={`${record.purpose}:${record.name}`} record={record}/>)}</tbody>
        </table> : <p className="ad-message">{t("admin.mail.records.none")}</p>}
      </section>
    </>}
  </>;
}
