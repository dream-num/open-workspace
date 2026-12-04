import { useState } from "react";
import { accountRoutes, OWN_ACCOUNTS, type AccountStep, type PasskeyRequest } from "@open-workspace/core/accounts";
import type { SignInMethod } from "@open-workspace/core/api";
import { ssoRoutes, type PublicSsoProvider } from "@open-workspace/core/sso";
import { signInAddress, takeSignInError } from "./account";
import { useT } from "./i18n";
import { AccountFailure, accountStep, failureText, getPasskey, passkeysHere } from "./own-account";
import { Checkbox } from "./ui/Checkbox";
import { SignInCard, SignInField } from "./SignInCard";

/**
 * What a workspace with accounts shows to someone it does not know yet. With accounts of the workspace's own (K7) it
 * follows Google's steps: the address, then a passkey first and the password as the other way, then the second step
 * when it is on; and a way to get back in. The company's provider, when there is one, is a button that leaves for it;
 * organization-configured SSO providers (BP18, ADP-060) are discovered strictly by email domain without disclosing
 * unrelated tenants or whether an individual account exists.
 */
type Step = "address" | "choose" | "password" | "code" | "forgot" | "sent";

async function discoverOrgSso(email: string): Promise<PublicSsoProvider[]> {
  try {
    const response = await fetch(window.location.origin + ssoRoutes.discover, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
      cache: "no-store",
    });
    if (!response.ok) return [];
    const data = await response.json() as { providers?: PublicSsoProvider[] };
    return Array.isArray(data.providers) ? data.providers : [];
  } catch {
    return [];
  }
}

const ssoStartHref = (provider: PublicSsoProvider) =>
  `${window.location.origin}${provider.start}?return=${encodeURIComponent(window.location.hash)}`;

export default function SignIn({ methods }: { methods: SignInMethod[] }) {
  const t = useT();
  const [error, setError] = useState<string>(() => takeSignInError() ?? "");
  const own = methods.some((method) => method.id === OWN_ACCOUNTS);
  const ways = methods.filter((method) => method.start);
  const [step, setStep] = useState<Step>("address");
  const [email, setEmail] = useState("");
  const [orgProviders, setOrgProviders] = useState<PublicSsoProvider[]>([]);
  const [ssoOpen, setSsoOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const [code, setCode] = useState("");
  const [ticket, setTicket] = useState("");
  const [mail, setMail] = useState(true);
  const [busy, setBusy] = useState(false);

  const go = (next: Step) => { setError(""); setStep(next); };
  async function attempt(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof AccountFailure && failure.reason === "provider" ? t("workspace.account.provider", { provider: failure.provider ?? "" }) : failureText(failure));
    } finally {
      setBusy(false);
    }
  }
  /** A step that ended in a session: the page starts over as the person, at the address it was on. */
  const finished = (answer: AccountStep) => {
    if (answer.step === "code") { setTicket(answer.ticket); setCode(""); go("code"); return; }
    window.location.reload();
  };
  const withPasskey = () => attempt(async () => {
    const options = await accountStep<PasskeyRequest>(accountRoutes.passkeyOptions);
    finished(await accountStep<AccountStep>(accountRoutes.passkey, { credential: await getPasskey(options) }));
  });
  const providers = ways.map((method) => <a key={method.id} href={signInAddress(method)}>{t("workspace.continueWith", { provider: method.name })}</a>);
  const discoveredLinks = orgProviders.map((provider) => (
    <a key={provider.id} className="primary" href={ssoStartHref(provider)}>{t("workspace.continueWith", { provider: provider.name })}</a>
  ));

  if (!own) {
    const lookupCompanySso = async () => {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setError("workspace.account.enterEmail"); return; }
      setBusy(true);
      setError("");
      try {
        const found = await discoverOrgSso(email.trim());
        setOrgProviders(found);
        if (found.length === 0) setError("workspace.sso.noneForDomain");
        else if (found.length === 1) window.location.assign(ssoStartHref(found[0]));
      } finally {
        setBusy(false);
      }
    };
    return <SignInCard title={t("workspace.signIn")} lead={t("workspace.toContinueToOpenWorkspace")} error={error}
      onSubmit={ssoOpen ? () => void lookupCompanySso() : undefined}>
      {providers}
      {!ways.length && !ssoOpen && <p>{t("workspace.thisWorkspaceHasNoWayOf")}</p>}
      {!ssoOpen ? (
        <button type="button" className="sign-in-text" onClick={() => { setError(""); setSsoOpen(true); }}>{t("workspace.sso.companySso")}</button>
      ) : <>
        <SignInField label={t("workspace.account.email")} type="email" inputMode="email" autoComplete="username" autoFocus value={email} onChange={setEmail}/>
        <div className="sign-in-actions">
          <button type="submit" className="primary" disabled={busy}>{t("workspace.account.next")}</button>
        </div>
        {discoveredLinks}
      </>}
    </SignInCard>;
  }

  if (step === "address") {
    const next = async () => {
      const trimmed = email.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) { setError("workspace.account.enterEmail"); return; }
      setBusy(true);
      setError("");
      try {
        setOrgProviders(await discoverOrgSso(trimmed));
      } finally {
        setBusy(false);
      }
      go(passkeysHere() ? "choose" : "password");
    };
    return <SignInCard className="own" title={t("workspace.signIn")} lead={t("workspace.toContinueToOpenWorkspace")} error={error} onSubmit={() => void next()}>
      <SignInField label={t("workspace.account.email")} type="email" inputMode="email" autoComplete="username webauthn" autoFocus value={email} onChange={setEmail}/>
      <div className="sign-in-actions">
        {passkeysHere() && <button type="button" className="sign-in-text" disabled={busy} onClick={() => void withPasskey()}>{t("workspace.account.signInWithPasskey")}</button>}
        <button type="submit" className="primary" disabled={busy}>{t("workspace.account.next")}</button>
      </div>
      {providers.length > 0 && <p className="sign-in-or">{t("workspace.account.or")}</p>}
      {providers}
    </SignInCard>;
  }

  const back = <button type="button" className="sign-in-text" onClick={() => { setPassword(""); setOrgProviders([]); go("address"); }}>{t("workspace.account.useAnotherAccount")}</button>;

  if (step === "choose") {
    return <SignInCard className="own" title={t("workspace.account.welcome")} person={email.trim()} error={error}>
      <p>{t("workspace.account.chooseLead")}</p>
      {discoveredLinks.length > 0 && <>
        {discoveredLinks}
        <p className="sign-in-or">{t("workspace.account.or")}</p>
      </>}
      <button type="button" className={discoveredLinks.length ? undefined : "primary"} disabled={busy} onClick={() => void withPasskey()}>{t("workspace.account.usePasskey")}</button>
      <button type="button" disabled={busy} onClick={() => go("password")}>{t("workspace.account.usePassword")}</button>
      <div className="sign-in-actions">{back}</div>
    </SignInCard>;
  }

  if (step === "password") {
    const submit = () => attempt(async () => finished(await accountStep<AccountStep>(accountRoutes.password, { email: email.trim(), password })));
    return <SignInCard className="own" title={t("workspace.account.welcome")} person={email.trim()} error={error} onSubmit={() => void submit()}>
      {discoveredLinks.length > 0 && <>
        {discoveredLinks}
        <p className="sign-in-or">{t("workspace.account.or")}</p>
      </>}
      <SignInField label={t("workspace.account.enterPassword")} type={shown ? "text" : "password"} autoComplete="current-password" autoFocus value={password} onChange={setPassword}/>
      <label className="sign-in-check"><Checkbox checked={shown} onChange={(event) => setShown(event.target.checked)}/>{t("workspace.account.showPassword")}</label>
      <div className="sign-in-actions">
        <button type="button" className="sign-in-text" onClick={() => go(passkeysHere() ? "choose" : "forgot")}>{t("workspace.account.tryAnotherWay")}</button>
        <button type="button" className="sign-in-text" onClick={() => go("forgot")}>{t("workspace.account.forgotPassword")}</button>
        <button type="submit" className="primary" disabled={busy || !password}>{t("workspace.account.next")}</button>
      </div>
    </SignInCard>;
  }

  if (step === "code") {
    const submit = () => attempt(async () => finished(await accountStep<AccountStep>(accountRoutes.code, { ticket, code: code.trim() })));
    return <SignInCard className="own" title={t("workspace.account.twoStep")} lead={t("workspace.account.twoStepLead")} person={email.trim() || undefined} error={error} onSubmit={() => void submit()}>
      <SignInField label={t("workspace.account.enterCode")} autoComplete="one-time-code" autoFocus value={code} onChange={setCode}/>
      <div className="sign-in-actions">
        {back}
        <button type="submit" className="primary" disabled={busy || !code.trim()}>{t("workspace.account.next")}</button>
      </div>
    </SignInCard>;
  }

  if (step === "forgot") {
    const send = () => attempt(async () => {
      const answer = await accountStep<{ mail: boolean }>(accountRoutes.recover, { email: email.trim() });
      setMail(answer.mail);
      go("sent");
    });
    return <SignInCard className="own" title={t("workspace.account.recovery")} lead={t("workspace.account.recoveryLead")} person={email.trim()} error={error} onSubmit={() => void send()}>
      <div className="sign-in-actions">
        {back}
        <button type="submit" className="primary" disabled={busy}>{t("workspace.account.sendLink")}</button>
      </div>
    </SignInCard>;
  }

  return <SignInCard className="own" title={t("workspace.account.recovery")} person={email.trim()} error={error}>
    <p role="status">{mail ? t("workspace.account.linkOnItsWay") : t("workspace.account.noMail")}</p>
    <div className="sign-in-actions">{back}</div>
  </SignInCard>;
}
