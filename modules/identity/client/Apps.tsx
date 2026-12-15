import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import type { OAuthClientPolicyRules } from "@open-workspace/core/api";
import { serviceAccountCapabilities } from "@open-workspace/core/service-account";
import { Info } from "@open-workspace/client-core/ui/icons";
import { capabilityCatalog, callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import ServiceAccounts from "./ServiceAccounts";
import "./apps.css";

interface Client {
  id: string;
  name: string;
  uri?: string;
  policy?: "trusted" | "blocked";
  rules?: OAuthClientPolicyRules;
  people: number;
  registeredAt: number;
}

const parseCsv = (raw: string) => [...new Set(raw.split(",").map((v) => v.trim()).filter(Boolean))];
const toCsv = (values?: readonly string[]) => (values ?? []).join(", ");

/**
 * Security › App access control: the apps and outside agents the organization's people gave access to their accounts,
 * and the ones its administrators trusted, blocked, or narrowed by V.8 client rules (audience, allowed toolsets,
 * read-only mode, and blocked sensitivity labels), after Google's console.
 */
export default function Apps() {
  const t = useT();
  const [available, setAvailable] = useState<{ clients: boolean; accounts: boolean } | null>();
  const [attempt, setAttempt] = useState(0);

  // Personal installations may have neither list. A failed catalog lookup is not proof of that.
  useEffect(() => {
    let live = true;
    setAvailable(undefined);
    void capabilityCatalog().then((entries) => {
      if (!live) return;
      const capability = (id: string) => entries.some((entry) => entry.id === id
        && entry.availability.state !== "not_enabled" && entry.availability.state !== "unsupported");
      setAvailable(entries.length ? {
        clients: capability("identity.client.list"),
        accounts: capability(serviceAccountCapabilities.list.id),
      } : null);
    }, () => { if (live) setAvailable(null); });
    return () => { live = false; };
  }, [attempt]);

  return <>
    <h1>{t("identity.apps.title")}</h1>
    {available === undefined && <p className="ad-message" role="status">{t("identity.sa.loading")}</p>}
    {available === null && <>
      <p className="ad-error" role="alert">{t("identity.apps.checkFailed")}</p>
      <button type="button" className="ad-button" onClick={() => setAttempt(attempt + 1)}>{t("identity.apps.retry")}</button>
    </>}
    {available && !available.clients && !available.accounts && <section className="ad-section id-auth-card">
      <h2 className="id-unavailable"><Info size={22}/>{t("identity.apps.off")}</h2>
      <p className="ad-lead">{t("identity.apps.offHint")}</p>
    </section>}
    {available?.clients && <AppClients/>}
    {available && (available.accounts ? <ServiceAccounts/> : <section className="ad-section id-auth-card" aria-labelledby="id-accounts-title">
      <h2 id="id-accounts-title">{t("identity.sa.title")}</h2>
      <p className="ad-lead">{t("identity.sa.unavailable")}</p>
    </section>)}
  </>;
}

function AppClients() {
  const t = useT();
  const locale = useLocale();
  const [clients, setClients] = useState<Client[]>();
  const [failure, setFailure] = useState("");
  const [editing, setEditing] = useState<Client>();
  const [readOnly, setReadOnly] = useState(false);
  const [toolsetsText, setToolsetsText] = useState("");
  const [blockedLabelsText, setBlockedLabelsText] = useState("");
  const [audienceMode, setAudienceMode] = useState<"everyone" | "restricted">("everyone");
  const [usersText, setUsersText] = useState("");
  const [groupsText, setGroupsText] = useState("");
  const [departmentsText, setDepartmentsText] = useState("");
  const [savingRules, setSavingRules] = useState(false);

  const load = useCallback(() => {
    setFailure("");
    callCapability<Client[]>("identity.client.list").then(setClients, (error: unknown) => setFailure(t(errorText(error))));
  }, [t]);
  useEffect(load, [load]);
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium" });

  async function choose(client: Client, policy: string) {
    setFailure("");
    try {
      await callCapability("identity.client.policy", { id: client.id, policy: policy === "none" ? null : policy });
      load();
    } catch (error) { setFailure(t(errorText(error))); }
  }

  function openRules(client: Client) {
    setFailure("");
    setEditing(client);
    const rules = client.rules;
    setReadOnly(Boolean(rules?.readOnly));
    setToolsetsText(toCsv(rules?.allowedToolsets));
    setBlockedLabelsText(toCsv(rules?.blockedSensitivityLabels));
    const hasScopedAudience = Boolean(
      rules?.audience && !rules.audience.everyone && (
        (rules.audience.users?.length ?? 0) > 0
        || (rules.audience.groups?.length ?? 0) > 0
        || (rules.audience.departments?.length ?? 0) > 0
      ),
    );
    setAudienceMode(hasScopedAudience ? "restricted" : "everyone");
    setUsersText(toCsv(rules?.audience?.users));
    setGroupsText(toCsv(rules?.audience?.groups));
    setDepartmentsText(toCsv(rules?.audience?.departments));
  }

  async function saveRules() {
    if (!editing) return;
    setSavingRules(true);
    setFailure("");
    try {
      const nextRules: OAuthClientPolicyRules = {};
      if (readOnly) nextRules.readOnly = true;
      const toolsets = parseCsv(toolsetsText);
      if (toolsets.length) nextRules.allowedToolsets = toolsets;
      const labels = parseCsv(blockedLabelsText);
      if (labels.length) nextRules.blockedSensitivityLabels = labels;
      if (audienceMode === "restricted") {
        const users = parseCsv(usersText);
        const groups = parseCsv(groupsText);
        const departments = parseCsv(departmentsText);
        if (users.length || groups.length || departments.length) {
          nextRules.audience = {
            everyone: false,
            ...(users.length ? { users } : {}),
            ...(groups.length ? { groups } : {}),
            ...(departments.length ? { departments } : {}),
          };
        }
      }
      await callCapability("identity.client.policy", {
        id: editing.id,
        rules: Object.keys(nextRules).length > 0 ? nextRules : null,
      });
      setEditing(undefined);
      load();
    } catch (error) {
      setFailure(t(errorText(error)));
    } finally {
      setSavingRules(false);
    }
  }

  function rulesSummary(rules: OAuthClientPolicyRules | undefined): string {
    if (!rules) return t("identity.apps.rulesNone");
    const parts: string[] = [];
    if (rules.readOnly) parts.push(t("identity.apps.ruleReadOnly"));
    if (rules.allowedToolsets?.length) parts.push(t("identity.apps.ruleToolsets", { list: rules.allowedToolsets.join(", ") }));
    if (rules.blockedSensitivityLabels?.length) parts.push(t("identity.apps.ruleBlockedLabels", { list: rules.blockedSensitivityLabels.join(", ") }));
    if (rules.audience && !rules.audience.everyone) {
      const count = (rules.audience.users?.length ?? 0) + (rules.audience.groups?.length ?? 0) + (rules.audience.departments?.length ?? 0);
      if (count > 0) parts.push(t("identity.apps.ruleAudienceScoped", { count }));
    }
    return parts.length ? parts.join(" · ") : t("identity.apps.rulesNone");
  }

  return <>
    <section className="ad-section" aria-labelledby="id-apps-title">
    <h2 id="id-apps-title">{t("identity.apps.people.title")}</h2>
    <p className="ad-lead">{t("identity.apps.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!clients && failure && <button type="button" className="ad-button" onClick={load}>{t("identity.apps.retry")}</button>}
    {!clients && !failure && <p className="ad-message" role="status">{t("identity.sa.loading")}</p>}
    {clients && !clients.length && <p className="ad-message">{t("identity.apps.none")}</p>}
    {clients && clients.length > 0 && <table className="ad-table" aria-label={t("identity.apps.title")}>
      <thead><tr><th>{t("identity.apps.app")}</th><th>{t("identity.apps.people")}</th><th>{t("identity.apps.registered")}</th><th>{t("identity.apps.rules")}</th><th>{t("identity.apps.access")}</th></tr></thead>
      <tbody>{clients.map((client) => <tr key={client.id}>
        <td><strong>{client.name}</strong>{client.uri && <><br/><span className="ad-lead">{new URL(client.uri).host}</span></>}</td>
        <td>{client.people}</td>
        <td>{date(client.registeredAt)}</td>
        <td>
          <span className="id-note">{rulesSummary(client.rules)}</span>
          <br/>
          <button type="button" className="id-link" aria-label={t("identity.apps.editRulesOf", { app: client.name })} onClick={() => openRules(client)}>
            {t("identity.apps.editRules")}
          </button>
        </td>
        <td><SelectControl aria-label={t("identity.apps.accessOf", { app: client.name })} value={client.policy ?? "none"} onChange={(event) => void choose(client, event.target.value)}>
          <option value="none">{t("identity.apps.unrestricted")}</option>
          <option value="trusted">{t("identity.apps.trusted")}</option>
          <option value="blocked">{t("identity.apps.blocked")}</option>
        </SelectControl></td>
      </tr>)}</tbody>
    </table>}
    </section>
    {editing && <Modal className="app-dialog id-dialog" labelledBy="id-client-rules-title" onClose={() => setEditing(undefined)}>
      <h2 id="id-client-rules-title">{t("identity.apps.rulesDialogTitle", { app: editing.name })}</h2>
      <form className="id-form" onSubmit={(event) => { event.preventDefault(); void saveRules(); }}>
        <label className="id-check">
          <input type="checkbox" checked={readOnly} onChange={(event) => setReadOnly(event.target.checked)}/>
          <span>{t("identity.apps.readOnlyLabel")}<small>{t("identity.apps.readOnlyHint")}</small></span>
        </label>
        <label>
          {t("identity.apps.allowedToolsetsLabel")}
          <input value={toolsetsText} placeholder={t("identity.apps.allowedToolsetsPlaceholder")} onChange={(event) => setToolsetsText(event.target.value)}/>
          <span className="id-note">{t("identity.apps.allowedToolsetsHint")}</span>
        </label>
        <label>
          {t("identity.apps.blockedLabelsLabel")}
          <input value={blockedLabelsText} placeholder={t("identity.apps.blockedLabelsPlaceholder")} onChange={(event) => setBlockedLabelsText(event.target.value)}/>
          <span className="id-note">{t("identity.apps.blockedLabelsHint")}</span>
        </label>
        <label>
          {t("identity.apps.audienceLabel")}
          <SelectControl value={audienceMode} onChange={(event) => setAudienceMode(event.target.value as "everyone" | "restricted")}>
            <option value="everyone">{t("identity.apps.audienceEveryone")}</option>
            <option value="restricted">{t("identity.apps.audienceRestricted")}</option>
          </SelectControl>
        </label>
        {audienceMode === "restricted" && <>
          <label>
            {t("identity.apps.audienceGroups")}
            <input value={groupsText} onChange={(event) => setGroupsText(event.target.value)}/>
          </label>
          <label>
            {t("identity.apps.audienceDepartments")}
            <input value={departmentsText} onChange={(event) => setDepartmentsText(event.target.value)}/>
          </label>
          <label>
            {t("identity.apps.audienceUsers")}
            <input value={usersText} onChange={(event) => setUsersText(event.target.value)}/>
          </label>
        </>}
        <div className="dialog-actions">
          <button type="button" className="text-button" onClick={() => setEditing(undefined)}>{t("identity.sa.cancel")}</button>
          <button type="submit" className="primary" disabled={savingRules}>{t("identity.apps.saveRules")}</button>
        </div>
      </form>
    </Modal>}
  </>;
}
