import { displayDate } from "../model";
import { useEffect, useState } from "react";
import { PASSWORD_MAX, PASSWORD_MIN } from "@open-workspace/core/accounts";
import { callCapability } from "../capabilities";
import { useLocale, useT } from "../i18n";
import { TextField } from "../ui/TextField";

interface Policy {
  enabled: boolean;
  required: boolean;
  days: number;
  expiresAt?: number;
  password?: boolean;
  active?: boolean;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

export function PublicLink({ id }: { id: string }) {
  const t = useT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState<Policy>();
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [days, setDays] = useState("1");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let current = true;
    callCapability<Policy>("drive.publiclink.get", { id }).then(result => {
      if (current) setPolicy(result);
    }).catch(() => { if (current) setError(t("workspace.public.failed")); });
    return () => { current = false; };
  }, [id, open, t]);

  async function change(create: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    setCopied(false);
    try {
      if (create) {
        // The server can look up a credential but cannot recover the original URL.
        const token = hex(crypto.getRandomValues(new Uint8Array(32)));
        const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
        const expiresAt = Date.now() + Number(days) * 86_400_000;
        const result = await callCapability<Policy>("drive.publiclink.create", { id, hash, expiresAt, ...(password ? { password } : {}) });
        setPolicy(result);
        setUrl(location.origin + location.pathname + "#/public-files/" + token);
      } else {
        setPolicy(await callCapability<Policy>("drive.publiclink.revoke", { id }));
        setUrl("");
      }
      setPassword("");
    } catch { setError(t("workspace.public.failed")); }
    finally { setBusy(false); }
  }

  return <details className="sh-public" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("workspace.public.title")}{policy?.expiresAt && !open && <span> · {t(policy.active ? "workspace.public.enabled" : "workspace.public.stopped")}</span>}</summary>
    {open && <>
      {policy && <>
        <p>{t(policy.enabled ? "workspace.public.explain" : "workspace.public.disabled")}</p>
        {policy.expiresAt && <div className="sh-public-status">
          <span>{t(policy.active ? "workspace.public.active" : "workspace.public.inactive", {
            date: displayDate(policy.expiresAt, locale, { dateStyle: "medium", timeStyle: "short" }),
          })} · {t(policy.password ? "workspace.public.protected" : "workspace.public.noPassword")}</span>
          <button className="sh-text" type="button" disabled={busy} onClick={() => void change(false)}>{t("workspace.public.revoke")}</button>
        </div>}
        {url && policy.active ? <>
          <input aria-label={t("workspace.public.title")} readOnly value={url} onFocus={event => event.target.select()}/>
          <button className="sh-outlined" type="button" onClick={() => void navigator.clipboard.writeText(url)
            .then(() => setCopied(true)).catch(() => setError(t("workspace.send.copyFailed")))}>
            {t(copied ? "workspace.share.linkCopied" : "workspace.public.copy")}
          </button>
        </> : policy.enabled && <form onSubmit={event => { event.preventDefault(); void change(true); }}>
          <TextField label={t("workspace.public.days", { max: policy.days })} type="number" min={1} max={policy.days}
            required value={days} onChange={event => setDays(event.target.value)}/>
          <TextField label={t(policy.required ? "workspace.public.password" : "workspace.public.optional")} type="password"
            autoComplete="new-password" minLength={PASSWORD_MIN} maxLength={PASSWORD_MAX} required={policy.required}
            value={password} onChange={event => setPassword(event.target.value)}/>
          {policy.expiresAt && <p>{t("workspace.public.warning")}</p>}
          <button className="sh-outlined" type="submit" disabled={busy}>{t(policy.expiresAt ? "workspace.public.replace" : "workspace.public.create")}</button>
        </form>}
      </>}
      {error && <p role="alert">{error}</p>}
    </>}
  </details>;
}
