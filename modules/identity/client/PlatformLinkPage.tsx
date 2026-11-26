import { useEffect, useState } from "react";
import { routes, type User } from "@open-workspace/core/api";
import type { PlatformSpeaker } from "@open-workspace/core/chat-platform";
import type { GrantDuration } from "@open-workspace/core/grant";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import { Avatar } from "@open-workspace/client-core/AccountMenu";
import { homeApp, type AppPageProps } from "@open-workspace/client-core/apps";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText, embedded } from "@open-workspace/client-core/text";
import { Check, FileText, Folder, Info, Minus, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { getLocale, translateParts, useT } from "@open-workspace/client-core/i18n";

interface Preview {
  app: ConsentRequestView["app"];
  items: NonNullable<ConsentRequestView["items"]>;
  account: User;
  organization: { id: string; name: string };
  speaker: PlatformSpeaker;
}

function Confirmation({ route }: { route: string }) {
  const t = useT();
  const [preview, setPreview] = useState<Preview & { etag: string }>();
  const [selected, setSelected] = useState<(GrantDuration | undefined)[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "saving" | "done" | "unavailable" | "declined" | "changed" | "failed">("loading");
  const [token] = useState(() => route.startsWith("/platform-link/review/") ? sessionStorage.getItem(route) : null);
  useEffect(() => {
    if (!token) { setStatus("unavailable"); return; }
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(routes.platformLinkRequest, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }), signal: controller.signal });
        if (response.status === 410) { sessionStorage.removeItem(route); setStatus("unavailable"); return; }
        const etag = response.headers.get("ETag");
        if (!response.ok || !etag) { setStatus("failed"); return; }
        const offer = await response.json() as Preview;
        setPreview({ ...offer, etag });
        setSelected(offer.items.map(() => undefined));
        setStatus("ready");
      } catch { if (!controller.signal.aborted) setStatus("failed"); }
    }
    void load();
    return () => controller.abort();
  }, [route, token]);
  async function confirm() {
    if (!preview || status !== "ready") return;
    setStatus("saving");
    try {
      const response = await fetch(routes.platformLinkConfirm, { method: "POST",
        headers: { "Content-Type": "application/json", "If-Match": preview.etag }, body: JSON.stringify({ token,
          selected: selected.flatMap((duration, index) => duration ? [{ index, duration }] : []) }) });
      if (response.status === 412) { setStatus("changed"); return; }
      if (!response.ok && response.status !== 409 && response.status !== 410) { setStatus("failed"); return; }
      setStatus(response.ok ? "done" : "unavailable");
      sessionStorage.removeItem(route);
    } catch { setStatus("failed"); }
  }
  const busy = status === "saving";
  const ready = preview && (status === "ready" || busy);
  const count = selected.filter(Boolean).length;
  function choose(index: number, duration?: GrantDuration) {
    setSelected(previous => previous.map((value, i) => i === index ? duration : value));
  }
  return <main className="sign-in"><div className="sign-in-card consent consent-grants">
    <header><ProductIcon kind={homeApp().id} size={20}/>{t("workspace.signIn")}</header>
    <div><h1>{t("identity.platformLink.title")}</h1>
      {ready && <>
        <p className="sign-in-person" aria-label={t("workspace.consentAccount", { account: preview.account.email ?? preview.account.name })}><Avatar user={preview.account} size={24}/><UserText>{preview.account.name}</UserText></p>
        <p><UserText>{preview.account.email ?? preview.account.id}</UserText></p>
        <p>{t("identity.platformLink.organization", { organization: embedded(preview.organization.name) })}</p>
        <div className="consent-organization"><strong>{t("identity.platformLink.speaker")}</strong>
          <p>{t("identity.platformLink.platform", { platform: embedded(preview.speaker.platform) })}</p>
          <p>{t("identity.platformLink.team", { team: embedded(preview.speaker.workspace) })}</p>
          <p>{t("identity.platformLink.user", { user: embedded(preview.speaker.user) })}</p>
        </div>
      </>}
    </div>
    <div className="sign-in-ways">{ready ? <>
      <div className="consent-notice"><Info size={20}/><p>{t("workspace.grantNotice")}</p></div>
      <h2>{translateParts("workspace.grantSelect", { app: <strong key="app"><UserText>{preview.app.name}</UserText></strong> })}</h2>
      <label className="sign-in-check"><span className="ow-checkbox">
        <input type="checkbox" checked={count === selected.length} disabled={busy}
          ref={input => { if (input) input.indeterminate = count > 0 && count < selected.length; }}
          onChange={event => setSelected(preview.items.map((item, i) => event.target.checked ? selected[i] ?? item.duration : undefined))}/>
        {count > 0 && count < selected.length ? <Minus size={16} aria-hidden/> : <Check size={16} aria-hidden/>}
      </span>{t("workspace.grantSelectAll")}</label>
      <ul className="consent-items">{preview.items.map(({ detail, resourceName, confirm, duration, choices }, index) => {
        const { kind, id } = detail.resource;
        const Icon = kind.endsWith(".folder") ? Folder : kind.endsWith(".file") ? FileText : ShieldCheck;
        const noun = id ? `workspace.grantNamed.${kind}` : `workspace.grantEvery.${kind}`;
        const label = t(noun);
        const resource = resourceName ?? (label === noun ? t(id ? "workspace.grantUnnamed" : "workspace.grantAllResources") : label);
        const actions = detail.actions.map(act => {
          const key = `workspace.grantAct.${act}`;
          const params = { form: "row", resource: embedded(resource) };
          const translated = t(key, params);
          return translated === key ? t("workspace.grantAct.other", params) : translated;
        });
        return <li key={index}><Icon size={22}/><div>
          <label htmlFor={`grant-${index}`}>{index === 0 ? t("identity.platformLink.reply") : new Intl.ListFormat(getLocale(), { type: "conjunction" }).format(actions)}</label>
          <details><summary>{t("workspace.grantDetails")}</summary>
            <p>{t("workspace.grantActions", { acts: detail.actions.join(", ") })}</p>
            <p>{t("workspace.grantResource", { resource: [resourceName, kind, id].filter(Boolean).map(value => embedded(value!)).join(" · ") })}</p>
            <p>{detail.audience === "organization" ? t("workspace.grantInside") : detail.audience
              ? t("workspace.grantRecipients", { names: detail.audience.map(embedded).join(", ") }) : t("workspace.grantNoAudience")}</p>
            <p>{t(confirm ? "workspace.grantConfirm" : "workspace.grantNoConfirm")}</p>
          </details>
          {selected[index] && <label className="consent-duration">{t("workspace.grantDuration")}
            <select value={selected[index]} disabled={busy} onChange={event => choose(index, event.target.value as GrantDuration)}>
              {choices.map(value => <option key={value} value={value}>{value === "once" ? t("workspace.grantOnce")
                : value === "until_revoked" ? t("workspace.grantUntilRevoked") : t("workspace.grantDays", { count: Number(value.slice(1, -1)) })}</option>)}
            </select></label>}
        </div><span className="ow-checkbox"><input id={`grant-${index}`} type="checkbox" disabled={busy} checked={Boolean(selected[index])}
          onChange={event => choose(index, event.target.checked ? duration : undefined)}/><Check size={16} aria-hidden/></span></li>;
      })}</ul>
      <p className="consent-note">{t("workspace.consentTrust", { app: embedded(preview.app.name) })}</p>
      <div className="consent-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => { sessionStorage.removeItem(route); setStatus("declined"); }}>{t("workspace.cancel")}</button>
        <button type="button" className="primary" disabled={busy || !count} onClick={() => void confirm()}>{t("identity.platformLink.confirm")}</button>
      </div>
    </> : <p role="status">{t(`identity.platformLink.${status}`)}</p>}</div>
  </div></main>;
}

export default function PlatformLinkPage({ route }: AppPageProps) {
  return <Confirmation key={route} route={route}/>;
}
