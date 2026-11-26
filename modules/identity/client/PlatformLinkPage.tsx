import { useEffect, useState } from "react";
import { routes, type User } from "@open-workspace/core/api";
import type { PlatformSpeaker } from "@open-workspace/core/chat-platform";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import "./connect.css";

interface Preview {
  account: User;
  organization: { id: string; name: string };
  speaker: PlatformSpeaker;
}

function Confirmation({ route }: { route: string }) {
  const t = useT();
  const [preview, setPreview] = useState<Preview & { etag: string }>();
  const [status, setStatus] = useState<"loading" | "ready" | "saving" | "done" | "unavailable" | "changed" | "failed">("loading");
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
        setPreview({ ...await response.json() as Preview, etag });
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
        headers: { "Content-Type": "application/json", "If-Match": preview.etag }, body: JSON.stringify({ token }) });
      if (response.status === 412) { setStatus("changed"); return; }
      if (!response.ok && response.status !== 409 && response.status !== 410) { setStatus("failed"); return; }
      setStatus(response.ok ? "done" : "unavailable");
      sessionStorage.removeItem(route);
    } catch { setStatus("failed"); }
  }
  if (preview && (status === "ready" || status === "saving")) return <section className="ca-card">
    <header><div><h2>{t("identity.platformLink.review")}</h2></div></header>
    <div className="ca-row"><h3>{t("identity.platformLink.speaker")}</h3>
      <p>{t("identity.platformLink.platform", { platform: preview.speaker.platform })}</p>
      <p>{t("identity.platformLink.team", { team: preview.speaker.workspace })}</p>
      <p>{t("identity.platformLink.user", { user: preview.speaker.user })}</p></div>
    <div className="ca-row"><h3>{t("identity.platformLink.account")}</h3>
      <p>{preview.account.name} ({preview.account.email ?? preview.account.id})</p>
      <p>{t("identity.platformLink.organization", { organization: preview.organization.name })}</p></div>
    <div className="ca-row"><button type="button" className="text-button" disabled={status === "saving"} onClick={() => void confirm()}>
      {t("identity.platformLink.confirm")}</button></div>
  </section>;
  return <p className="ca-lead" role="status">{t("identity.platformLink." + status)}</p>;
}

export default function PlatformLinkPage({ app, route }: AppPageProps) {
  const t = useT();
  return <div className="ph ca-shell"><ProductBar app={app}/>
    <main className="ca-page"><h1>{t("identity.platformLink.title")}</h1><Confirmation key={route} route={route}/></main>
  </div>;
}
