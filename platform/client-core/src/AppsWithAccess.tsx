import { useCallback, useEffect, useState } from "react";
import { callCapability } from "./capabilities";
import { useLocale, useT } from "./i18n";
import { errorText, Modal } from "./shell";

interface Granted { grant: string; app: string; name: string; uri?: string; workspace: string; workspaceName?: string; scopes: string[]; grantedAt: number; usedAt?: number }

/**
 * The apps a person gave access to their account (K1), as Google's account page lists "Third-party apps with account
 * access": each app, what it may do and when it last did something, and a way to remove its access. Removing it
 * stops its calls at once, and its tasks at their next step. A grant is for one organization (AGF-030): an app the
 * person allowed in two is listed twice, each under its organization's name, and each is removed on its own.
 */
export default function AppsWithAccess({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [apps, setApps] = useState<Granted[]>();
  const [error, setError] = useState("");
  const load = useCallback(() => {
    callCapability<Granted[]>("identity.app.list").then(setApps, (failure: unknown) => setError(errorText(failure)));
  }, []);
  useEffect(load, [load]);
  const date = (value: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(value);
  async function remove(entry: Granted) {
    setError("");
    try {
      await callCapability("identity.app.revoke", { grant: entry.grant });
      load();
    } catch (failure) { setError(errorText(failure)); }
  }
  // An app allowed in several organizations has a way out of each, named apart.
  const removal = (entry: Granted) => entry.workspaceName && apps?.some((other) => other.app === entry.app && other.grant !== entry.grant)
    ? t("workspace.removeAccessOfIn", { app: entry.name, organization: entry.workspaceName }) : t("workspace.removeAccessOf", { app: entry.name });
  // A sign-in app's grant (K8) names what it was shared: who the person is, the name, the address, the groups.
  const signInScope: Record<string, string> = { openid: "workspace.appKnowsYou", profile: "workspace.appSeesProfile", email: "workspace.appSeesEmail", groups: "workspace.appSeesGroups" };
  const scope = (name: string) => t(signInScope[name] ?? (name === "read" ? "workspace.appCanRead" : name === "write" ? "workspace.appCanWrite" : "workspace.appCanAdminister"));
  return <Modal className="file-dialog apps-dialog" labelledBy="apps-title" onClose={onClose}>
    <h2 id="apps-title">{t("workspace.appsWithAccess")}</h2>
    <p>{t("workspace.appsWithAccessLead")}</p>
    {apps && !apps.length && <p>{t("workspace.noAppsWithAccess")}</p>}
    {apps && apps.length > 0 && <ul className="apps-list" aria-label={t("workspace.appsWithAccess")}>
      {apps.map((entry) => <li key={entry.grant}>
        <div>
          <strong>{entry.name}</strong>
          {entry.workspaceName && <span>{t("workspace.consentIn", { name: entry.workspaceName })}</span>}
          <span>{entry.scopes.map(scope).join(" · ")}</span>
          <span>{t("workspace.appGrantedOn", { date: date(entry.grantedAt) })}{entry.usedAt ? ` · ${t("workspace.appLastUsed", { date: date(entry.usedAt) })}` : ""}</span>
        </div>
        <button type="button" className="text-button" aria-label={removal(entry)} onClick={() => void remove(entry)}>
          {t("workspace.removeAccess")}
        </button>
      </li>)}
    </ul>}
    {error && <p className="error" role="alert">{t(error)}</p>}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Modal>;
}
