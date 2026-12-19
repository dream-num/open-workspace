import { useEffect, useState } from "react";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { setupCapabilities, setupRoutes } from "@open-workspace/core/setup";
import { LoadingBar } from "../ui/LoadingBar";
import { callCapability, CapabilityRefusal } from "../capabilities";
import { getLocale, localeNames, useT } from "../i18n";
import { accountStep, createPasskey, failureText, passkeysHere } from "../own-account";
import { SignInField } from "../SignInCard";

/*
 * The first step (SET-010): the administrator's name, address and way in, a passkey first or a password, and the
 * organization's name, with the language, formats and time zone this browser proposes, shown to confirm. The link
 * the terminal printed is taken here, once, and only when the person goes on; then the step is the capability a
 * program calls (identity.setup.administrator), and the password or passkey is added as a signed-in person adds one.
 */

const browserFormats = () => (typeof navigator !== "undefined" && navigator.language) || "en-US";
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function Administrator({ token, begun, known, done, onTokenUsed }: {
  token?: string;
  begun: boolean;
  known?: { name?: string; organization?: string };
  done(): void;
  onTokenUsed?(): void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [organization, setOrganization] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [withPassword, setWithPassword] = useState(!passkeysHere());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Opened once, and only once the person goes on: a second opening is refused.
  const [opened, setOpened] = useState(begun);
  // After a reload the account's ways in say whether it was made: the page fills it in and goes on to its way in (SET-053).
  const [made, setMade] = useState(false);
  const [checked, setChecked] = useState(!begun);
  useEffect(() => {
    if (!begun) return;
    void callCapability<{ email: string; password: unknown; passkeys: unknown[] }>("identity.account.get")
      .then((ways) => {
        // The account made earlier, filled in again; while it cannot sign in its address may still be changed.
        setMade(true);
        setEmail(ways.email);
        if (known?.name) setName(known.name);
        if (known?.organization) setOrganization(known.organization);
      }, () => undefined)
      .finally(() => setChecked(true));
  }, [begun]);
  const language = getLocale();
  const formats = browserFormats();
  const zone = browserZone();

  async function submit() {
    setError("");
    if (!name.trim()) return setError("workspace.account.enterName");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setError("workspace.setup.administrator.enterEmail");
    if (!organization.trim()) return setError("workspace.setup.administrator.enterOrganization");
    if (withPassword && password !== confirm) return setError("workspace.account.passwordsDiffer");
    setBusy(true);
    try {
      if (!opened) {
        if (!token) throw new Error("workspace.setup.linkEndedLead");
        try {
          await accountStep(setupRoutes.begin, { token });
        } catch (beginError) {
          // A token that the server explicitly refused as used/expired must not stay cached in sessionStorage.
          if (beginError instanceof Error && "status" in beginError) {
            const status = Number((beginError as { status?: unknown }).status);
            if (status >= 400 && status < 500 && status !== 429) onTokenUsed?.();
          }
          throw beginError;
        }
        onTokenUsed?.();
        setOpened(true);
      }
      // Done again while the account has no way in: the same address, or another one given here.
      await callCapability(setupCapabilities.administrator.id, {
        name: name.trim(), email: email.trim(), organization: organization.trim(), uiLocale: language, formatLocale: formats, timeZone: zone,
      });
      setMade(true);
      // The way in is added as a signed-in person adds one: no secret is a capability's input.
      if (withPassword) await accountStep(accountRoutes.setPassword, { password }, "PUT");
      else {
        const options = await accountStep<PasskeyCreation>(accountRoutes.passkeyCreation, {});
        await accountStep(accountRoutes.passkeys, { name: t("workspace.account.firstPasskey"), credential: await createPasskey(options) });
      }
      done();
    } catch (failure) {
      setError(failure instanceof CapabilityRefusal ? failure.message : failureText(failure));
      // A passkey the browser did not make leaves the account without a way in: a password is the other way.
      if (!withPassword && failure instanceof DOMException) setWithPassword(true);
    } finally {
      setBusy(false);
    }
  }

  if (!checked) return <LoadingBar label={t("workspace.setup.opening")}/>;
  return <form className="setup-step" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <h1>{t("workspace.setup.administrator.title")}</h1>
    <p className="setup-lead">{made ? t("workspace.setup.administrator.wayIn", { email }) : t("workspace.setup.administrator.lead")}</p>
    {error && <p className="setup-error" role="alert">{t(error)}</p>}
    <SignInField label={t("workspace.account.yourName")} autoComplete="name" autoFocus value={name} onChange={setName}/>
    <SignInField label={t("workspace.setup.administrator.email")} type="email" inputMode="email" autoComplete="email" value={email} onChange={setEmail}/>
    {withPassword ? <>
      <SignInField label={t("workspace.account.createPassword")} type="password" autoComplete="new-password" value={password} onChange={setPassword} hint={t("workspace.account.passwordHint")}/>
      <SignInField label={t("workspace.account.confirmPassword")} type="password" autoComplete="new-password" value={confirm} onChange={setConfirm}/>
    </> : <p>{t("workspace.account.passkeyLead")}</p>}
    {passkeysHere() && <button type="button" className="setup-text" onClick={() => { setError(""); setWithPassword(!withPassword); }}>
      {withPassword ? t("workspace.account.usePasskeyInstead") : t("workspace.account.usePasswordInstead")}
    </button>}
    <>
      <SignInField label={t("workspace.setup.administrator.organization")} autoComplete="organization" value={organization} onChange={setOrganization}/>
      <dl className="setup-facts" aria-label={t("workspace.setup.administrator.fromBrowser")}>
        <div><dt>{t("workspace.setup.administrator.language")}</dt><dd>{localeNames[language] ?? language}</dd></div>
        <div><dt>{t("workspace.setup.administrator.formats")}</dt><dd>{formats}</dd></div>
        <div><dt>{t("workspace.setup.administrator.timeZone")}</dt><dd>{zone}</dd></div>
      </dl>
      <p className="setup-note">{t("workspace.setup.administrator.fromBrowser")}</p>
    </>
    <div className="setup-actions">
      <button type="submit" className="primary" disabled={busy}>{withPassword ? t("workspace.account.createAccount") : t("workspace.account.createPasskey")}</button>
    </div>
  </form>;
}
