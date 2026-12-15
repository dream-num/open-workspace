import { displayDate } from "@open-workspace/client-core/model";
import { useEffect, useState } from "react";
import { API } from "@open-workspace/core/api";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { Button } from "@open-workspace/client-core/ui/Button";
import "./access-form.css";
import "./public-file.css";

interface View { title: string; rows: string[]; expiresAt: number }
type Result = View | { locked: true; incorrect?: boolean } | "expired" | "limited";

async function readView(token: string, password?: string): Promise<Result> {
  const response = await fetch(API + "/drive/public/open", {
    method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, password }),
  });
  if (response.status === 429) return "limited";
  return response.ok ? response.json() : "expired";
}

export default function PublicFile({ route }: { route: string }) {
  const t = useT();
  const locale = useLocale();
  const token = route.split("/")[2] ?? "";
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  useEffect(() => {
    let current = true;
    readView(token).catch(() => "expired" as const).then(view => { if (current) setResult(view); });
    return () => { current = false; };
  }, [token]);
  useEffect(() => {
    if (!result || typeof result === "string" || !("expiresAt" in result)) return;
    // Browsers clamp long delays. Recheck the wall clock after sleep as well.
    const check = () => { if (Date.now() >= result.expiresAt) setResult("expired"); };
    const timer = window.setInterval(check, 1000);
    document.addEventListener("visibilitychange", check);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, [result]);
  async function unlock() {
    setBusy(true);
    try { setResult(await readView(token, password)); }
    catch { setResult("expired"); }
    finally { setPassword(""); setBusy(false); }
  }
  return <main className="dr-public">
    <article>
      <strong>{t("drive.public.readOnly")}</strong>
      {typeof result === "string" ? <h1 role="alert">{t(result === "limited" ? "drive.public.limited" : "drive.public.unavailable")}</h1>
        : result && ("locked" in result ? <form className="dr-access-form" onSubmit={event => { event.preventDefault(); void unlock(); }}>
          <h1>{t("drive.public.enter")}</h1>
          <TextField label={t("drive.public.password")} type="password" required autoComplete="current-password" value={password}
            onChange={event => setPassword(event.target.value)}/>
          {result.incorrect && <p role="alert">{t("drive.public.incorrect")}</p>}
          <Button type="submit" variant="filled" disabled={busy}>{t("drive.public.open")}</Button>
        </form> : <>
          <h1>{result.title}</h1>
          <small>{t("drive.public.expiry", { date: displayDate(result.expiresAt, locale, { dateStyle: "medium", timeStyle: "short" }) })}</small>
          {result.rows.map((text, index) => <p key={index}>{text}</p>)}
        </>)}
    </article>
  </main>;
}
