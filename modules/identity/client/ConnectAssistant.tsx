import { useState } from "react";
import { routes } from "@open-workspace/core/api";
import { administers } from "@open-workspace/core/organization";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { Copy, KeyRound, Keyboard, Sparkles } from "@open-workspace/client-core/ui/icons";
import "./connect.css";
import "./agents.css";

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
 * commands; both act as the person, with the scopes they allow. What a connected assistant may do, and taking it
 * back, is in My agents. A workspace of one's own has no accounts: assistants on this computer connect without signing in.
 */
export default function ConnectAssistant({ app }: AppPageProps) {
  const t = useT();
  const who = useSession();
  const withAccounts = Boolean(who?.methods.some((method) => method.start));
  const [toolsets, setToolsets] = useState<(typeof toolsetChoices)[number]>("core");
  const origin = window.location.origin;
  const address = `${origin}${routes.mcp}${toolsets === "core" ? "" : `?toolsets=${toolsets}`}`;
  const scopes = ["read", "write", ...administers(who?.principal?.workspace?.role) ? ["administer"] : []];
  const scopeText = (scope: string) => t(scope === "read" ? "workspace.appCanRead" : scope === "write" ? "workspace.appCanWrite" : "workspace.appCanAdminister");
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
          <p className="ca-note">{t("identity.connect.toolAccess")}</p>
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
          <p className="ca-note">{t("identity.connect.installLater")}</p>
          {withAccounts ? <>
            <Copyable label={t("identity.connect.fromCopy")} value={`pnpm cli login --server ${origin} --scope read`}/>
            <p>{t("identity.connect.deviceCode")}</p>
          </> : <p>{t("identity.connect.localCli")}</p>}
        </div>
        <div className="ca-row">
          <h3>{t("identity.connect.skills")}</h3>
          <p>{t("identity.connect.skillsLead")}</p>
          <Copyable label={t("identity.connect.skills")} value={withAccounts ? "pnpm cli skills get core" : `WORKSPACE_SERVER=${origin} pnpm cli skills get core`}/>
        </div>
      </section>

      <section className="ca-card" aria-labelledby="ca-apps">
        <header><KeyRound size={24}/><div><h2 id="ca-apps">{t("identity.connect.agentsTitle")}</h2><p>{withAccounts ? t("identity.connect.agentsLead") : t("identity.connect.noTokens")}</p></div></header>
        {withAccounts && <div className="ca-row"><a className="ma-link" href="#/agents">{t("identity.connect.agentsOpen")}</a></div>}
      </section>
    </main>
  </div>;
}
