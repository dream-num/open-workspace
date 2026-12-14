import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import { accountRoutes, type PasskeyCreation, type SecondStepSetup, type WaysIn } from "@open-workspace/core/accounts";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { accountStep, createPasskey, failureText, passkeysHere, RESET_TICKET } from "@open-workspace/client-core/own-account";
import { KeyRound, Lock, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { BrowsersSection } from "./BrowsersSection";
import "./connect.css";

/**
 * Signing in and security (K7, ACC-002, ACC-003), after Google Account's Security page, "How you sign in to Google":
 * the person's passkeys by name, their password and the second step, each changed here. A secret the person types
 * or is shown (a password, the authenticator's key, the recovery codes) goes only through the sign-in routes and is
 * shown once; what only reads or removes goes through the capabilities, served to this page alone.
 */
export default function Security({ app }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const [ways, setWays] = useState<WaysIn | null>();
  const [failure, setFailure] = useState("");
  const [done, setDone] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; name: string }>();
  const [choosing, setChoosing] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [setup, setSetup] = useState<SecondStepSetup>();
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[]>();
  const [reset] = useState(() => sessionStorage.getItem(RESET_TICKET) ?? "");
  const load = useCallback(() => {
    callCapability<WaysIn>("identity.account.get").then(setWays, () => setWays(null));
  }, []);
  useEffect(load, [load]);
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium" });
  async function attempt(work: () => Promise<WaysIn | void>, success = "") {
    setFailure("");
    setDone("");
    try {
      const answer = await work();
      if (answer) setWays(answer);
      else load();
      setDone(success);
    } catch (error) {
      setFailure(failureText(error));
    }
  }

  const addPasskey = () => attempt(async () => {
    const options = await accountStep<PasskeyCreation>(accountRoutes.passkeyCreation, {});
    return accountStep<WaysIn>(accountRoutes.passkeys, { name: t("identity.security.newPasskey"), credential: await createPasskey(options) });
  }, "identity.security.passkeyAdded");
  const choosePassword = () => attempt(async () => {
    const answer = await accountStep<WaysIn>(accountRoutes.setPassword, { password: next, ...(reset ? { reset } : { current }) }, "PUT");
    sessionStorage.removeItem(RESET_TICKET);
    setChoosing(false);
    setCurrent("");
    setNext("");
    return answer;
  }, "identity.security.passwordChanged");
  const startSecondStep = () => attempt(async () => { setSetup(await accountStep<SecondStepSetup>(accountRoutes.secondStep, {})); });
  const confirmSecondStep = () => attempt(async () => {
    const answer = await accountStep<{ recoveryCodes: string[] }>(accountRoutes.secondStep, { code: code.trim() }, "PUT");
    setCodes(answer.recoveryCodes);
    setSetup(undefined);
    setCode("");
  });

  return <div className="ph ca-shell">
    <ProductBar app={app}/>
    <main className="ca-page">
      <h1>{t("identity.security.title")}</h1>
      <p className="ca-lead">{t("identity.security.lead")}</p>
      {failure && <p className="ca-error" role="alert">{t(failure)}</p>}
      {done && <p className="ca-row" role="status">{t(done)}</p>}
      {ways === null && <p className="ca-row">{t("identity.security.notOwn")}</p>}
      {ways && <>
        {ways.boundTo && <p className="ca-row">{t("identity.security.boundTo", { provider: ways.boundTo })}</p>}
        <section className="ca-card" aria-labelledby="sec-passkeys">
          <header><KeyRound size={24}/><div><h2 id="sec-passkeys">{t("identity.security.passkeys")}</h2><p>{t("identity.security.passkeysLead")}</p></div></header>
          <ul className="ca-apps" aria-label={t("identity.security.passkeys")}>
            {ways.passkeys.map((passkey) => <li key={passkey.id} className="ca-row">
              {renaming?.id === passkey.id
                ? <form onSubmit={(event) => { event.preventDefault(); void attempt(() => callCapability<WaysIn>("identity.passkey.rename", renaming)).then(() => setRenaming(undefined)); }}>
                  <label>{t("identity.security.passkeyName")} <input value={renaming.name} autoFocus onChange={(event) => setRenaming({ ...renaming, name: event.target.value })}/></label>
                  <button type="submit" className="text-button">{t("identity.security.save")}</button>
                </form>
                : <div>
                  <strong>{passkey.name}</strong>
                  <span>{t("identity.security.created", { date: date(passkey.createdAt) })}{passkey.usedAt ? ` · ${t("identity.security.lastUsed", { date: date(passkey.usedAt) })}` : ""}</span>
                </div>}
              <span>
                <button type="button" className="text-button" aria-label={t("identity.security.renameOf", { name: passkey.name })} onClick={() => setRenaming({ id: passkey.id, name: passkey.name })}>{t("identity.security.rename")}</button>
                <button type="button" className="text-button" aria-label={t("identity.security.removeOf", { name: passkey.name })}
                  onClick={() => void attempt(() => callCapability<WaysIn>("identity.passkey.remove", { id: passkey.id }))}>{t("identity.security.remove")}</button>
              </span>
            </li>)}
          </ul>
          <div className="ca-row">
            <button type="button" className="text-button" disabled={!passkeysHere()} title={passkeysHere() ? undefined : t("identity.security.noPasskeysHere")} onClick={() => void addPasskey()}>
              {t("identity.security.createPasskey")}
            </button>
          </div>
        </section>

        <section className="ca-card" aria-labelledby="sec-password">
          <header><Lock size={24}/><div><h2 id="sec-password">{t("identity.security.password")}</h2>
            <p>{ways.password ? t("identity.security.passwordChangedOn", { date: date(ways.password.changedAt) }) : t("identity.security.noPassword")}</p></div></header>
          {!choosing && <div className="ca-row">
            <span>
              <button type="button" className="text-button" onClick={() => setChoosing(true)}>{ways.password ? t("identity.security.changePassword") : t("identity.security.choosePassword")}</button>
              {ways.password && <button type="button" className="text-button" onClick={() => void attempt(() => callCapability<WaysIn>("identity.password.remove"))}>{t("identity.security.removePassword")}</button>}
            </span>
          </div>}
          {choosing && <form className="ca-row" onSubmit={(event) => { event.preventDefault(); void choosePassword(); }}>
            {ways.password && !reset && <label>{t("identity.security.currentPassword")} <input type="password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)}/></label>}
            <label>{t("identity.security.newPassword")} <input type="password" autoComplete="new-password" value={next} onChange={(event) => setNext(event.target.value)}/></label>
            <p className="ca-note">{t("workspace.account.passwordHint")}</p>
            <span><button type="submit" className="text-button">{t("identity.security.save")}</button>
              <button type="button" className="text-button" onClick={() => setChoosing(false)}>{t("identity.security.cancel")}</button></span>
          </form>}
        </section>

        <section className="ca-card" aria-labelledby="sec-second">
          <header><ShieldCheck size={24}/><div><h2 id="sec-second">{t("identity.security.twoStep")}</h2>
            <p>{ways.secondStep ? t("identity.security.twoStepOn", { date: date(ways.secondStep.since), count: ways.secondStep.recoveryCodesLeft }) : t("identity.security.twoStepOff")}</p></div></header>
          {codes && <div className="ca-row" role="status">
            <h3>{t("identity.security.backupCodes")}</h3>
            <p>{t("identity.security.backupCodesLead")}</p>
            <code aria-label={t("identity.security.backupCodes")} className="sec-codes">{codes.join("\n")}</code>
          </div>}
          {setup && <form className="ca-row" onSubmit={(event) => { event.preventDefault(); void confirmSecondStep(); }}>
            <p>{t("identity.security.scanLead")}</p>
            <code aria-label={t("identity.security.setupKey")}>{setup.secret}</code>
            <a href={setup.uri}>{t("identity.security.openInApp")}</a>
            <label>{t("workspace.account.enterCode")} <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)}/></label>
            <span><button type="submit" className="text-button">{t("identity.security.turnOn")}</button></span>
          </form>}
          {!setup && <div className="ca-row">
            {ways.secondStep
              ? <span><button type="button" className="text-button" onClick={() => void attempt(() => callCapability<WaysIn>("identity.secondstep.disable"))}>{t("identity.security.turnOff")}</button></span>
              : <span><button type="button" className="text-button" disabled={!ways.password} title={ways.password ? undefined : t("identity.security.twoStepNeedsPassword")} onClick={() => void startSecondStep()}>
                {t("identity.security.setUp")}
              </button></span>}
          </div>}
        </section>
      </>}
      <BrowsersSection/>
    </main>
  </div>;
}
