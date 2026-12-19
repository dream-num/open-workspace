import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Check, ChevronDown, Copy, ExternalLink } from "@open-workspace/client-core/ui/icons";
import type { ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import { platformName } from "./chat-platform-name";

const appTokenScope = "connections:write";
const steps = ["identity.platformSetup.choose", "identity.platformSetup.createApp", "identity.platformSetup.enterCredentials", "identity.platformSetup.verify"];
export function SetupSteps({ current }: { current: 1 | 2 | 3 | 4 }) {
  const t = useT();
  return <ol className="id-setup-steps" aria-label={t("identity.platformSetup.progress")}>
    {steps.map((label, i) => <li key={label} aria-current={current === i + 1 ? "step" : undefined} className={i + 1 < current ? "done" : undefined}>
      <span aria-hidden="true">{i + 1 < current ? <Check size={16}/> : i + 1}</span>{t(label)}
    </li>)}
  </ol>;
}

export function DeveloperConsole({ platform }: { platform: string }) {
  const t = useT();
  const url = platform === "slack" ? "https://api.slack.com/apps" : platform === "lark" ? "https://open.larksuite.com/app" : "https://open.feishu.cn/app";
  return <a className="id-platform-console" href={url} target="_blank" rel="noopener noreferrer">
    {t("identity.platformSetup.console", { platform: platformName(t, platform) })}<ExternalLink size={16}/>
  </a>;
}

export function Preparation({ platform, socket }: { platform: string; socket: boolean }) {
  const t = useT();
  const slack = platform === "slack";
  return <aside className="ad-card id-guide">
    <h2>{t("identity.platformSetup.prepare", { platform: platformName(t, platform) })}</h2>
    <ol className="id-platform-next">
      <li>{t(slack ? "identity.platformSetup.workspace" : "identity.platformSetup.feishuApp")}</li>
      <li>{t(slack ? "identity.platformSetup.slackPrepare" : "identity.platformSetup.feishuPrepare")}</li>
      <li>{t(socket ? "identity.platformSetup.network" : "identity.platformSetup.callbackHint")}</li>
    </ol>
    <DeveloperConsole platform={platform}/>
  </aside>;
}

function CopyButton({ label, value, compact = false }: { label: string; value: string; compact?: boolean }) {
  const t = useT();
  const [result, setResult] = useState("");
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(""), 4000);
    return () => clearTimeout(timer);
  }, [result, value]);
  const title = t("identity.platformSetup.copyOf", { label });
  const copied = result === "identity.platformSetup.copied";
  return <>
    <button type="button" className={compact ? "ad-text-button" : "ad-button"} aria-label={title} title={title}
      onClick={async () => {
        try { await navigator.clipboard.writeText(value); setResult("identity.platformSetup.copied"); }
        catch { setResult("identity.platformSetup.copyError"); }
      }}>
      {copied ? <Check size={16}/> : <Copy size={16}/>}{!compact && t("identity.platformSetup.copy")}
    </button>
    {result && <small role="status">{t(result)}</small>}
  </>;
}

export function CopyValue({ label, value }: { label: string; value: string }) {
  return <div className="id-copy"><span>{label}</span><code aria-label={label}>{value}</code>
    <CopyButton label={label} value={value}/></div>;
}

// Read the actual connector manifest, including any extra permissions for private pairing.
function entries(source: unknown, ...path: string[]) {
  for (const key of path) {
    if (!source || typeof source !== "object") return [];
    source = Reflect.get(source, key);
  }
  return Array.isArray(source) ? source.flatMap((entry: unknown) => {
    if (typeof entry === "string") return [entry];
    return entry && typeof entry === "object" && "event" in entry && typeof entry.event === "string" ? [entry.event] : [];
  }) : [];
}

const reasons: Record<string, string> = {
  "app_mentions:read": "identity.platformSetup.mentions", "im:message.group_at_msg:readonly": "identity.platformSetup.mentions",
  "im:history": "identity.platformSetup.direct", "im:message.p2p_msg:readonly": "identity.platformSetup.direct",
  "chat:write": "identity.platformSetup.send", "im:message:send_as_bot": "identity.platformSetup.send",
  "channels:read": "identity.platformSetup.channels", "groups:read": "identity.platformSetup.groups",
  "im:chat:readonly": "identity.platformSetup.chats", "files:write": "identity.platformSetup.upload",
  "reactions:read": "identity.platformSetup.reactions", "groups:history": "identity.platformSetup.history",
  "users:read": "identity.platformSetup.users", "im:message.group_msg": "identity.platformSetup.history",
  "im:message:readonly": "identity.platformSetup.read",
};

function Codes({ values }: { values: string[] }) {
  const t = useT();
  return <ul className="id-permissions">{values.map(value => <li key={value}>
    <div>{reasons[value] && <span>{t(reasons[value])}</span>}<code>{value}</code></div>
    <CopyButton label={value} value={value} compact/>
  </li>)}</ul>;
}

export function EventGuide({ row }: { row: ChatInstallation }) {
  const t = useT();
  const slack = row.platform === "slack";
  const events = slack ? entries(row.manifest, "settings", "event_subscriptions", "bot_events") : entries(row.manifest, "events", "subscribe");
  let instructions: string;
  if (slack) instructions = t(row.socketMode ? "identity.platformSetup.slackEvents" : "identity.platformSetup.slackCallback");
  else if (row.socketMode) instructions = t(row.connection?.state === "connected" ? "identity.platformSetup.feishuSubscribe" : "identity.platformSetup.feishuSocket");
  else instructions = t("identity.platformSetup.feishuCallback");
  return <>
    <h3>{t("identity.platformSetup.events")}</h3>
    <p>{instructions}</p>
    <Codes values={events}/>
    {!slack && <p>{t("identity.platformSetup.feishuInstall")}</p>}
  </>;
}

export function Permissions({ row }: { row: ChatInstallation }) {
  const t = useT();
  const slack = row.platform === "slack";
  const scopes = slack ? entries(row.manifest, "oauth_config", "scopes", "bot") : entries(row.manifest, "scopes", "tenant");
  const manifest = JSON.stringify(row.manifest, null, 2);
  const label = t("identity.platformSetup.manifest");
  const checklist = <>
    <h3>{t(slack ? "identity.platformSetup.botScopes" : "identity.platformSetup.tenantScopes", { count: scopes.length })}</h3>
    <Codes values={scopes}/>
    <EventGuide row={row}/>
  </>;
  return <section className="ad-card id-guide">
    <h2>{t(slack ? "identity.platformSetup.import" : "identity.platformSetup.apply")}</h2>
    <DeveloperConsole platform={row.platform}/>
    {slack ? <>
      <p>{t("identity.platformSetup.slackApp")}</p>
      <div className="id-manifest-copy"><strong>{label}</strong><CopyButton key={manifest} label={label} value={manifest}/></div>
      {row.socketMode ? <>
        <p>{t("identity.platformSetup.slackSocket")}</p>
        <div className="id-app-token"><code>{appTokenScope}</code><CopyButton label={appTokenScope} value={appTokenScope} compact/></div>
      </> : <p>{t("identity.platformSetup.slackCallback")}</p>}
      <p>{t("identity.platformSetup.slackInstall")}</p>
      <details className="id-config"><summary>{t("identity.platformSetup.reference", { count: scopes.length })}<ChevronDown size={18}/></summary>{checklist}</details>
    </> : <>
      <p>{t("identity.platformSetup.applyHint")}</p>
      {checklist}
    </>}
    <details className="id-config"><summary>{t("identity.platformSetup.viewManifest")}<ChevronDown size={18}/></summary>
      <code className="ad-cli-block" aria-label={label}>{manifest}</code>
    </details>
  </section>;
}

export function TestGuide({ row }: { row: ChatInstallation }) {
  const t = useT();
  return <section className="ad-card id-guide">
    <h2>{t("identity.platformSetup.tryBot")}</h2>
    <p>{t("identity.platformSetup.manual")}</p>
    <ol className="id-platform-next">
      <li>{t("identity.platformSetup.testInvite", { app: row.appName })}</li>
      <li>{t("identity.platformSetup.testLink")}</li>
      <li>{t("identity.platformSetup.testReply")}</li>
    </ol>
    <p className="id-callout">{t("identity.platformSetup.testHelp")}</p>
  </section>;
}
