import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import ServiceAccounts from "./ServiceAccounts";
import "./apps.css";

interface Client { id: string; name: string; uri?: string; policy?: "trusted" | "blocked"; people: number; registeredAt: number }

/**
 * Security › App access control: the apps the organization's people gave access to their accounts, and the ones its
 * administrators trusted or blocked, after Google's console. Blocking an app stops its calls at once, for everyone.
 * Whether people may use apps nobody trusted is the setting "Apps people may use" on the organization's settings.
 *
 * The page shows two kinds of caller apart (K6, decision 0056): the apps people gave access to their own accounts,
 * each acting for a person, and the organization's service accounts, which act for no person and have a section of
 * their own below (ServiceAccounts.tsx).
 */
export default function Apps() {
  const t = useT();
  const locale = useLocale();
  const [clients, setClients] = useState<Client[]>();
  const [failure, setFailure] = useState("");
  const load = useCallback(() => {
    callCapability<Client[]>("identity.client.list").then(setClients, (error: unknown) => setFailure(t(errorText(error))));
  }, [t]);
  useEffect(load, [load]);
  const date = (value: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(value);
  async function choose(client: Client, policy: string) {
    setFailure("");
    try {
      await callCapability("identity.client.policy", { id: client.id, policy: policy === "none" ? null : policy });
      load();
    } catch (error) { setFailure(t(errorText(error))); }
  }
  return <>
    <h1>{t("identity.apps.title")}</h1>
    <section className="ad-section" aria-labelledby="id-apps-title">
    <h2 id="id-apps-title">{t("identity.apps.people.title")}</h2>
    <p className="ad-lead">{t("identity.apps.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {clients && !clients.length && <p className="ad-message">{t("identity.apps.none")}</p>}
    {clients && clients.length > 0 && <table className="ad-table" aria-label={t("identity.apps.title")}>
      <thead><tr><th>{t("identity.apps.app")}</th><th>{t("identity.apps.people")}</th><th>{t("identity.apps.registered")}</th><th>{t("identity.apps.access")}</th></tr></thead>
      <tbody>{clients.map((client) => <tr key={client.id}>
        <td><strong>{client.name}</strong>{client.uri && <><br/><span className="ad-lead">{new URL(client.uri).host}</span></>}</td>
        <td>{client.people}</td>
        <td>{date(client.registeredAt)}</td>
        <td><select aria-label={t("identity.apps.accessOf", { app: client.name })} value={client.policy ?? "none"} onChange={(event) => void choose(client, event.target.value)}>
          <option value="none">{t("identity.apps.unrestricted")}</option>
          <option value="trusted">{t("identity.apps.trusted")}</option>
          <option value="blocked">{t("identity.apps.blocked")}</option>
        </select></td>
      </tr>)}</tbody>
    </table>}
    </section>
    <ServiceAccounts/>
  </>;
}
