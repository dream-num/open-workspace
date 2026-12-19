import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useState } from "react";
import { routes, type User } from "@open-workspace/core/api";
import type { PlatformSpeaker } from "@open-workspace/core/chat-platform";
import type { GrantDuration } from "@open-workspace/core/grant";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ConsentItems, ConsentPrimaryAction } from "@open-workspace/client-core/ConsentItems";
import { WorkspaceMark } from "@open-workspace/client-core/shell";
import { UserText, embedded } from "@open-workspace/client-core/text";
import { Info } from "@open-workspace/client-core/ui/icons";
import { translateParts, useT } from "@open-workspace/client-core/i18n";
import { PlatformMark } from "./ChatPlatformMark";
import { platformName } from "./chat-platform-name";
import "./chat-platforms.css";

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
    const chosen = selected.flatMap((duration, index) => duration ? [{ index, duration }] : []);
    if (!preview || !chosen.length || status !== "ready") return;
    setStatus("saving");
    try {
      const response = await fetch(routes.platformLinkConfirm, { method: "POST",
        headers: { "Content-Type": "application/json", "If-Match": preview.etag }, body: JSON.stringify({ token, selected: chosen }) });
      if (response.status === 412) { setStatus("changed"); return; }
      if (!response.ok && response.status !== 409 && response.status !== 410) { setStatus("failed"); return; }
      setStatus(response.ok ? "done" : "unavailable");
      sessionStorage.removeItem(route);
    } catch { setStatus("failed"); }
  }
  const busy = status === "saving";
  const ready = preview && (status === "ready" || busy);
  // The one item a link offers is to reply where the speaker mentions the bot: named so, in the shared consent rows.
  const items = preview?.items.map(item => ({ ...item, resourceName: t("identity.platformLink.replyIn", { app: preview.app.name }) }));
  return <main className="sign-in"><div className="sign-in-card consent consent-grants id-platform-consent">
    <header><WorkspaceMark size={20}/>{t("identity.platformLink.accounts")}</header>
    <div><h1>{t("identity.platformLink.title")}</h1>
      {ready && <>
        <p className="sign-in-person" aria-label={t("workspace.consentAccount", { account: preview.account.email ?? preview.account.name })}><PersonChip name={preview.account.name} email={preview.account.email} size={24}/></p>
        <p><UserText>{preview.account.email ?? preview.account.id}</UserText></p>
        <p>{t("identity.platformLink.organization", { organization: embedded(preview.organization.name) })}</p>
        <p>{t("identity.platformLink.privacy")}</p>
        <div className="consent-organization"><strong>{t("identity.platformLink.speaker")}</strong>
          <p className="id-speaker-platform"><PlatformMark platform={preview.speaker.platform} size={20}/>{t("identity.platformLink.platform", { platform: embedded(platformName(t, preview.speaker.platform)) })}</p>
          <p>{t("identity.platformLink.team", { team: embedded(preview.speaker.workspace) })}</p>
          <p>{t("identity.platformLink.user", { user: embedded(preview.speaker.user) })}</p>
        </div>
      </>}
    </div>
    <div className="sign-in-ways">{ready && items?.length ? <>
      <div className="consent-notice"><Info size={20}/><p>{t("workspace.grantNotice")}</p></div>
      <h2>{translateParts("workspace.grantSelect", { app: <strong key="app"><UserText>{preview.app.name}</UserText></strong> })}</h2>
      <ConsentItems items={items} selected={selected} onChange={setSelected} busy={busy}/>
      <p className="consent-note">{t("workspace.consentTrust", { app: embedded(preview.app.name) })}</p>
      <div className="consent-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => { sessionStorage.removeItem(route); setStatus("declined"); }}>{t("workspace.cancel")}</button>
        <ConsentPrimaryAction items={items} selected={selected} onClick={() => void confirm()} busy={busy}/>
      </div>
    </> : <p role="status">{t(`identity.platformLink.${status}`)}</p>}
      {status === "done" && <><p>{t("identity.platformLink.next")}</p>
        <a href="#/agents">{t("identity.platformLink.manage")}</a></>}
    </div>
  </div></main>;
}

export default function PlatformLinkPage({ route }: AppPageProps) {
  return <Confirmation key={route} route={route}/>;
}
