import { useState } from "react";
import { accountRoutes, type AccountStep, type PasskeyCreation, type SecondStepSetup, type SignInOwed as Owed, type WaysIn } from "@open-workspace/core/accounts";
import { routes } from "@open-workspace/core/api";
import { useT } from "./i18n";
import { AccountFailure, accountStep, createPasskey, failureText, passkeysHere, RESET_TICKET } from "./own-account";
import { SignInCard, SignInField } from "./SignInCard";
import { Checkbox } from "./ui/Checkbox";

/**
 * Signed in, and the organization requires a second step or a security key this session did not give (BP18, ADP-010
 * and ADP-011). After Google's "Your organization requires 2-Step Verification" step: the person sets up what is
 * required before anything else, gives the code of the second step their account already has, or signs in again with
 * the passkey or key they have. The server lets this session reach these steps and signing out, and nothing else.
 */
type Step = "choose" | "app" | "codes";

export default function SignInOwed({ owed }: { owed: Owed }) {
  const t = useT();
  const [step, setStep] = useState<Step>("choose");
  const [setup, setSetup] = useState<SecondStepSetup>();
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [shown, setShown] = useState(false);
  const [reset, setReset] = useState(() => sessionStorage.getItem(RESET_TICKET) ?? "");
  const key = owed.requirement === "security-key";
  const person = owed.email ?? owed.name;

  async function attempt(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof DOMException ? "workspace.owed.passkeyFailed" : failureText(failure));
    } finally {
      setBusy(false);
    }
  }
  const done = () => window.location.reload();
  const signOut = () => attempt(async () => {
    await fetch(routes.signOut, { method: "POST", cache: "no-store" });
    done();
  });
  /** A passkey, or a key that is carried rather than synced when one is required, made and kept: the session counts. */
  const addPasskey = () => attempt(async () => {
    const options = await accountStep<PasskeyCreation>(accountRoutes.passkeyCreation, key ? { securityKey: true } : {});
    await accountStep<WaysIn>(accountRoutes.passkeys, { name: t(key ? "workspace.owed.keyName" : "workspace.owed.passkeyName"), credential: await createPasskey(options) });
    done();
  });
  const out = <button type="button" className="sign-in-text" disabled={busy} onClick={() => void signOut()}>{t("workspace.owed.signOut")}</button>;
  const title = t(key ? "workspace.owed.keyTitle" : "workspace.owed.twoStepTitle");

  if (owed.next === "change") {
    // The organization's password policy asks for a new password (BP18, ADP-020), after Google's "Change password" step.
    // Someone who came back through a recovery link has its ticket instead of the password they forgot.
    const submit = () => attempt(async () => {
      try {
        await accountStep<WaysIn>(accountRoutes.setPassword, reset ? { reset, password: next } : { current, password: next }, "PUT");
      } catch (failure) {
        if (reset && failure instanceof AccountFailure && failure.status === 401) {
          sessionStorage.removeItem(RESET_TICKET);
          setReset("");
        }
        throw failure;
      }
      sessionStorage.removeItem(RESET_TICKET);
      done();
    });
    return <SignInCard className="own" title={t("workspace.owed.changeTitle")}
      lead={t(owed.because === "expired" ? "workspace.owed.changeExpired" : "workspace.owed.changePolicy", { organization: owed.organization })}
      person={person} error={error} onSubmit={() => void submit()}>
      {!reset && <SignInField label={t("workspace.owed.currentPassword")} type={shown ? "text" : "password"} autoComplete="current-password" autoFocus value={current} onChange={setCurrent}/>}
      <SignInField label={t("workspace.owed.newPassword")} type={shown ? "text" : "password"} autoComplete="new-password" autoFocus={Boolean(reset)} value={next} onChange={setNext} hint={t("workspace.account.passwordHint")}/>
      <label className="sign-in-check"><Checkbox checked={shown} onChange={(event) => setShown(event.target.checked)}/>{t("workspace.account.showPassword")}</label>
      <div className="sign-in-actions">
        {out}
        <button type="submit" className="primary" disabled={busy || (!reset && !current) || !next}>{t("workspace.owed.changePassword")}</button>
      </div>
    </SignInCard>;
  }

  if (owed.next === "sign-in") {
    return <SignInCard className="own" title={title} person={person} error={error}>
      <p>{t(key ? "workspace.owed.signInWithKey" : "workspace.owed.signInWithPasskey", { organization: owed.organization })}</p>
      <div className="sign-in-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void signOut()}>{t("workspace.owed.signInAgain")}</button>
      </div>
    </SignInCard>;
  }

  if (owed.next === "present") {
    const submit = () => attempt(async () => {
      await accountStep<AccountStep>(accountRoutes.presentSecondStep, { code: code.trim() });
      done();
    });
    return <SignInCard className="own" title={t("workspace.account.twoStep")} lead={t("workspace.owed.presentLead", { organization: owed.organization })} person={person} error={error} onSubmit={() => void submit()}>
      <SignInField label={t("workspace.account.enterCode")} autoComplete="one-time-code" inputMode="numeric" autoFocus value={code} onChange={setCode}/>
      <div className="sign-in-actions">
        {out}
        <button type="submit" className="primary" disabled={busy || !code.trim()}>{t("workspace.account.next")}</button>
      </div>
    </SignInCard>;
  }

  if (step === "codes") {
    return <SignInCard className="own" title={t("workspace.owed.codesTitle")} lead={t("workspace.owed.codesLead")} person={person} error={error}>
      <p aria-label={t("workspace.owed.codesTitle")}><code>{codes.join(" · ")}</code></p>
      <div className="sign-in-actions">
        <button type="button" className="primary" onClick={done}>{t("workspace.owed.continue")}</button>
      </div>
    </SignInCard>;
  }

  if (step === "app" && setup) {
    const confirm = () => attempt(async () => {
      const answer = await accountStep<{ recoveryCodes: string[] }>(accountRoutes.secondStep, { code: code.trim() }, "PUT");
      setCodes(answer.recoveryCodes);
      setStep("codes");
    });
    return <SignInCard className="own" title={t("workspace.owed.appTitle")} lead={t("workspace.owed.appLead")} person={person} error={error} onSubmit={() => void confirm()}>
      <p>{t("workspace.owed.setupKey")} <code aria-label={t("workspace.owed.setupKey")}>{setup.secret}</code></p>
      <p><a href={setup.uri}>{t("workspace.owed.openInApp")}</a></p>
      <SignInField label={t("workspace.account.enterCode")} autoComplete="one-time-code" inputMode="numeric" autoFocus value={code} onChange={setCode}/>
      <div className="sign-in-actions">
        {out}
        <button type="submit" className="primary" disabled={busy || !code.trim()}>{t("workspace.owed.turnOn")}</button>
      </div>
    </SignInCard>;
  }

  const startApp = () => attempt(async () => {
    setSetup(await accountStep<SecondStepSetup>(accountRoutes.secondStep, {}));
    setCode("");
    setStep("app");
  });
  const here = passkeysHere();
  return <SignInCard className="own" title={title} lead={t(key ? "workspace.owed.keyLead" : "workspace.owed.twoStepLead", { organization: owed.organization })} person={person} error={error}>
    {key && <p>{t("workspace.owed.keyNote")}</p>}
    <button type="button" className="primary" disabled={busy || !here} title={here ? undefined : t("workspace.owed.noPasskeysHere")} onClick={() => void addPasskey()}>
      {t(key ? "workspace.owed.addKey" : "workspace.owed.addPasskey")}
    </button>
    {!here && <p>{t("workspace.owed.noPasskeysHere")}</p>}
    {!key && <button type="button" disabled={busy} onClick={() => void startApp()}>{t("workspace.owed.useApp")}</button>}
    <div className="sign-in-actions">{out}</div>
  </SignInCard>;
}
