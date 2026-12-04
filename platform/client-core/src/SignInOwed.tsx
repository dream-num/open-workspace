import { useState } from "react";
import { accountRoutes, type AccountStep, type PasskeyCreation, type SecondStepSetup, type SignInOwed as Owed, type WaysIn } from "@open-workspace/core/accounts";
import { routes } from "@open-workspace/core/api";
import { useT } from "./i18n";
import { accountStep, createPasskey, failureText, passkeysHere } from "./own-account";
import { SignInCard, SignInField } from "./SignInCard";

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
