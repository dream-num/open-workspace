import { useCallback, useEffect, useState } from "react";
import { routes } from "@open-workspace/core/api";
import { administers } from "@open-workspace/core/organization";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Copy, KeyRound, Keyboard, Sparkles } from "@open-workspace/client-core/ui/icons";
import "./connect.css";

interface Granted { grant: string; app: string; name: string; workspaceName?: string; scopes: string[]; grantedAt: number; usedAt?: number }

/** The toolsets the page offers to put in the address; `core` is what the address lists without one (AGF-017). */
const toolsetChoices = ["core", "all"] as const;

/** A line to copy, with its button. */
function Copyable({ label, value }: { label: string; value: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return <div className="ca-copy">
    <code aria-label={label}>{value}</code>
    <button type="button" className="text-button" aria-label={t("identity.connect.copyOf", { what: label })} onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => setCopied(false))}>
      <Copy size={18}/>{copied ? t("identity.connect.copied") : t("identity.connect.copy")}
    </button>
  </div>;
}

/**
 * The person's page for connecting an AI assistant (AGF-016, AGT-12), after Google Account's "Your connections to
 * third-party apps & services": a lead, then cards. MCP is for every assistant, the command line for those that run
 * commands; both act as the person, with the scopes they allow, and the apps that have access are listed with a way
 * to take it back. A workspace of one's own has no accounts: assistants on this computer connect without signing in.
 */
export default function ConnectAssistant({ app }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const withAccounts = Boolean(who?.methods.some((method) => method.start));
  const [toolsets, setToolsets] = useState<(typeof toolsetChoices)[number]>("core");
  const [apps, setApps] = useState<Granted[]>();
  const [failure, setFailure] = useState("");
  const load = useCallback(() => {
    if (!withAccounts) return;
    callCapability<Granted[]>("identity.app.list").then(setApps, (error: unknown) => setFailure(errorText(error)));
  }, [withAccounts]);
  useEffect(load, [load]);
  const origin = window.location.origin;
  const address = `${origin}${routes.mcp}${toolsets === "core" ? "" : `?toolsets=${toolsets}`}`;
  const scopes = ["read", "write", ...administers(who?.principal?.workspace?.role) ? ["administer"] : []];
  const scopeText = (scope: string) => t(scope === "read" ? "workspace.appCanRead" : scope === "write" ? "workspace.appCanWrite" : "workspace.appCanAdminister");
  const date = (value: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(value);
  // A grant is for one organization (AGF-030): an app allowed in several has a way out of each, named apart.
  const removal = (entry: Granted) => entry.workspaceName && apps?.some((other) => other.app === entry.app && other.grant !== entry.grant)
    ? t("workspace.removeAccessOfIn", { app: entry.name, organization: entry.workspaceName }) : t("workspace.removeAccessOf", { app: entry.name });
  async function remove(entry: Granted) {
    setFailure("");
    try {
      await callCapability("identity.app.revoke", { grant: entry.grant });
      load();
    } catch (error) { setFailure(errorText(error)); }
  }
  return <div className="ph ca-shell">
    <ProductBar app={app}/>
    <main className="ca-page">
      <h1>{t("identity.connect.title")}</h1>
      <p className="ca-lead">{t("identity.connect.lead")}</p>

      <section className="ca-card" aria-labelledby="ca-mcp">
        <header><Sparkles size={24}/><div><h2 id="ca-mcp">{t("identity.connect.mcpTitle")}</h2><p>{t("identity.connect.mcpLead")}</p></div></header>
        <div className="ca-row">
          <h3>{t("identity.connect.address")}</h3>
          <Copyable label={t("identity.connect.address")} value={address}/>
          <fieldset className="ca-choice">
            <legend>{t("identity.connect.tools")}</legend>
            {toolsetChoices.map((choice) => <label key={choice}>
              <input type="radio" name="toolsets" value={choice} checked={toolsets === choice} onChange={() => setToolsets(choice)}/>
              {t(choice === "core" ? "identity.connect.toolsCore" : "identity.connect.toolsAll")}
            </label>)}
          </fieldset>
          <details className="ca-clients"><summary>{t("identity.connect.clientExamples")}</summary>
            <h3>{t("identity.connect.vscode")}</h3>
            <Copyable label={t("identity.connect.vscode")} value={JSON.stringify({ servers: { workspace: { type: "http", url: address } } }, null, 2)}/>
            <h3>{t("identity.connect.claudeCode")}</h3>
            <Copyable label={t("identity.connect.claudeCode")} value={`claude mcp add --transport http workspace '${address}'`}/>
          </details>
        </div>
        <div className="ca-row">
          <h3>{t("identity.connect.signIn")}</h3>
          <p>{withAccounts ? t("identity.connect.signInAccounts") : t("identity.connect.signInLocal")}</p>
          {withAccounts && <ul className="ca-scopes" aria-label={t("identity.connect.scopes")}>
            {scopes.map((scope) => <li key={scope}><code>{scope}</code> {scopeText(scope)}</li>)}
          </ul>}
        </div>
      </section>

      <section className="ca-card" aria-labelledby="ca-cli">
        <header><Keyboard size={24}/><div><h2 id="ca-cli">{t("identity.connect.cliTitle")}</h2><p>{t("identity.connect.cliLead")}</p></div></header>
        <div className="ca-row">
          <h3>{t("identity.connect.install")}</h3>
          <div className="ca-copy ca-disabled" aria-disabled="true">
            <code>npm install -g @open-workspace/cli</code>
          </div>
          <p className="ca-note">{t("identity.connect.installLater")}</p>
          <Copyable label={t("identity.connect.fromCopy")} value={`pnpm cli login --server ${origin} --authorization-details '<grant-items-json>'`}/>
        </div>
        <div className="ca-row">
          <h3>{t("identity.connect.skills")}</h3>
          <p>{t("identity.connect.skillsLead")}</p>
          <Copyable label={t("identity.connect.skills")} value="pnpm cli skills get core"/>
        </div>
      </section>

      <section className="ca-card" aria-labelledby="ca-apps">
        <header><KeyRound size={24}/><div><h2 id="ca-apps">{t("workspace.appsWithAccess")}</h2><p>{withAccounts ? t("workspace.appsWithAccessLead") : t("identity.connect.noTokens")}</p></div></header>
        {failure && <p className="ca-error" role="alert">{t(failure)}</p>}
        {withAccounts && apps && !apps.length && <p className="ca-row">{t("workspace.noAppsWithAccess")}</p>}
        {withAccounts && apps && apps.length > 0 && <ul className="ca-apps" aria-label={t("workspace.appsWithAccess")}>
          {apps.map((entry) => <li key={entry.grant} className="ca-row">
            <div>
              <strong>{entry.name}</strong>
              {entry.workspaceName && <span>{t("workspace.consentIn", { name: entry.workspaceName })}</span>}
              <span>{entry.scopes.map(scopeText).join(" · ")}</span>
              <span>{t("workspace.appGrantedOn", { date: date(entry.grantedAt) })}{entry.usedAt ? ` · ${t("workspace.appLastUsed", { date: date(entry.usedAt) })}` : ""}</span>
            </div>
            <button type="button" className="text-button" aria-label={removal(entry)} onClick={() => void remove(entry)}>{t("workspace.removeAccess")}</button>
          </li>)}
        </ul>}
      </section>
    </main>
  </div>;
}
