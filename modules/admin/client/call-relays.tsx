import { useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";

interface Profile { urls: string[]; lifetime: number; secretSet: boolean; managed: boolean; versions: { urls: number; lifetime: number; secret: number } }

export function RelaySettings({ onSaved }: { onSaved(): void }) {
  const t = useT();
  const [profile, setProfile] = useState<Profile>();
  const [addresses, setAddresses] = useState(""), [lifetime, setLifetime] = useState(""), [key, setKey] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [saved, setSaved] = useState(false);
  function show(value: Profile) {
    setProfile(value); setAddresses(value.urls.join("\n")); setLifetime(String(value.lifetime)); setKey("");
  }
  useEffect(() => {
    let active = true;
    void callCapability<Profile>("rtc.relay.get").then(value => { if (active) show(value); }, reason => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, []);
  async function save(inherit: boolean) {
    if (!profile || busy) return;
    setBusy(true); setError(""); setSaved(false);
    try {
      const input = inherit ? { inherit: true } : { urls: addresses.split(/\r?\n/).map(line => line.trim()).filter(Boolean), lifetime: Number(lifetime), ...(key && { secret: key }) };
      show(await callCapability<Profile>("rtc.relay.update", { versions: profile.versions, ...input }));
      setSaved(true); onSaved();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  const submit = (event: FormEvent) => { event.preventDefault(); void save(false); };
  return <section className="ad-section" aria-labelledby="calls-relays">
    <h2 id="calls-relays">{t("admin.calls.relays.title")}</h2>
    {profile && <form onSubmit={submit}>
      <p>{t(profile.managed ? "admin.calls.relays.managed" : "admin.calls.relays.host")}</p>
      <label className="ad-field">{t("admin.calls.relays.addresses")}<textarea rows={3} value={addresses}
        onChange={event => { setAddresses(event.target.value); setSaved(false); }}/></label>
      <label className="ad-field">{t("admin.calls.relays.key")}<input type="password" autoComplete="new-password" value={key}
        onChange={event => { setKey(event.target.value); setSaved(false); }}/></label>
      <p className="ad-hint">{t(profile.secretSet ? "admin.calls.relays.hasKey" : "admin.calls.relays.needsKey")}</p>
      <label className="ad-field">{t("admin.calls.relays.lifetime")}<input type="number" min={60} max={86400} required value={lifetime}
        onChange={event => { setLifetime(event.target.value); setSaved(false); }}/></label>
      <button type="submit" className="ad-button" disabled={busy}>{t("admin.calls.relays.save")}</button>{" "}
      {profile.managed && <button type="button" className="ad-button" disabled={busy} onClick={() => void save(true)}>{t("admin.calls.relays.inherit")}</button>}
    </form>}
    {error && <p className="ad-error" role="alert">{error}</p>}
    {saved && <p role="status">{t("admin.calls.relays.saved")}</p>}
  </section>;
}
