import { useBrand } from "./brand";
import { useEffect, useState } from "react";
import {
  accountRoutes,
  ACTIVATION_CODE_LENGTH,
  OWN_ACCOUNTS,
  type AccountStep,
  type ActivationLookupResult,
  type PasskeyCreation,
  type PasskeyRequest,
} from "@open-workspace/core/accounts";
import type { SignInMethod } from "@open-workspace/core/api";
import { ssoRoutes, type PublicSsoProvider } from "@open-workspace/core/sso";
import { clearSignInError, readSignInError, signInAddress } from "./account";
import { useT } from "./i18n";
import { AccountFailure, accountStep, createPasskey, failureText, getPasskey, passkeysHere } from "./own-account";
import { Checkbox } from "./ui/Checkbox";
import { SignInCard, SignInField } from "./SignInCard";

/**
 * What a workspace with accounts shows to someone it does not know yet. With accounts of the workspace's own (K7) it
 * follows Google's steps: the address, then a passkey first and the password as the other way, then the second step
 * when it is on; a way to activate a CSV-imported employee account with a one-time code or link; and a way to get
 * back in. The company's provider, when there is one, is a button that leaves for it; organization-configured SSO
 * providers (BP18, ADP-060) are discovered strictly by email domain without disclosing unrelated tenants or whether
 * an individual account exists.
 */
type Step = "address" | "choose" | "password" | "code" | "forgot" | "sent" | "activateLookup" | "activateComplete";

interface ActivationLookupResponse extends ActivationLookupResult {
  hasCredentials?: boolean;
  canEditName?: boolean;
}

const readActivationHashToken = (): string | undefined => {
  if (typeof window === "undefined") return undefined;
  const match = /^#\/activate\/([\w-]{20,100})$/.exec(window.location.hash);
  return match ? match[1] : undefined;
};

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
  const product = useBrand()?.productName ?? t("workspace.brand.name");
  const [error, setError] = useState<string>(() => readSignInError() ?? "");
  const own = methods.some((method) => method.id === OWN_ACCOUNTS);
  const ways = methods.filter((method) => method.start);
  const [pendingActivation, setPendingActivation] = useState<{ token: string; seq: number } | undefined>(() => {
    const initial = own ? readActivationHashToken() : undefined;
    return initial ? { token: initial, seq: 0 } : undefined;
  });
  const [step, setStep] = useState<Step>(() => (pendingActivation ? "activateLookup" : "address"));
  const [email, setEmail] = useState("");
  const [orgProviders, setOrgProviders] = useState<PublicSsoProvider[]>([]);
  const [ssoOpen, setSsoOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const [code, setCode] = useState("");
  const [ticket, setTicket] = useState("");
  const [mail, setMail] = useState(true);
  const [busy, setBusy] = useState(false);

  // One-time activation state for CSV/bulk onboarded employees.
  const [activationToken, setActivationToken] = useState<string | undefined>(pendingActivation?.token);
  const [activationCode, setActivationCode] = useState("");
  const [activationInfo, setActivationInfo] = useState<ActivationLookupResponse | null>(null);
  const [activationName, setActivationName] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [activationPassword, setActivationPassword] = useState("");
  const [activationConfirm, setActivationConfirm] = useState("");
  const [activateWithPassword, setActivateWithPassword] = useState(!passkeysHere());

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

  useEffect(() => {
    clearSignInError();
  }, []);

  useEffect(() => {
    if (!own) return;
    const onHashChange = () => {
      const next = readActivationHashToken();
      if (!next) return;
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/`);
      setError("");
      setActivationToken(next);
      setActivationInfo(null);
      setActivationCode("");
      setEmployeeId("");
      setActivationPassword("");
      setActivationConfirm("");
      setStep("activateLookup");
      setPendingActivation((prev) => ({ token: next, seq: (prev?.seq ?? 0) + 1 }));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [own]);

  useEffect(() => {
    if (!own || !pendingActivation) return;
    if (/^#\/activate\/([\w-]{20,100})$/.test(window.location.hash)) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/`);
    }
    let live = true;
    setBusy(true);
    setError("");
    accountStep<ActivationLookupResponse>(accountRoutes.activateLookup, { token: pendingActivation.token })
      .then((info) => {
        if (!live) return;
        setActivationInfo(info);
        setEmail(info.email);
        setActivationName(info.name);
        setStep("activateComplete");
      })
      .catch((failure) => {
        if (!live) return;
        setActivationToken(undefined);
        setError(failureText(failure));
        setStep("activateLookup");
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => { live = false; };
  }, [own, pendingActivation]);

  /** A step that ended in a session: the page starts over as the person, at the address it was on. */
  const finished = (answer: AccountStep) => {
    if (answer.step === "code") { setTicket(answer.ticket); setCode(""); go("code"); return; }
    window.location.reload();
  };
  const activationFinished = (answer: AccountStep) => {
    if (answer.step !== "done") return;
    window.history.replaceState(null, "", `${window.location.pathname}#/onboarding`);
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
    return <SignInCard title={t("workspace.signIn")} lead={t("workspace.toContinueToOpenWorkspace", { product })} error={error}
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
    return <SignInCard className="own" title={t("workspace.signIn")} lead={t("workspace.toContinueToOpenWorkspace", { product })} error={error} onSubmit={() => void next()}>
      <SignInField label={t("workspace.account.email")} type="email" inputMode="email" autoComplete="username webauthn" autoFocus value={email} onChange={setEmail}/>
      <div className="sign-in-actions">
        {passkeysHere() && <button type="button" className="sign-in-text" disabled={busy} onClick={() => void withPasskey()}>{t("workspace.account.signInWithPasskey")}</button>}
        <button type="submit" className="primary" disabled={busy}>{t("workspace.account.next")}</button>
      </div>
      <div className="sign-in-actions" style={{ marginTop: "4px", justifyContent: "flex-start" }}>
        <button
          type="button"
          className="sign-in-text"
          disabled={busy}
          onClick={() => {
            setPendingActivation(undefined);
            setActivationToken(undefined);
            setActivationInfo(null);
            setActivationCode("");
            setEmployeeId("");
            setActivationPassword("");
            setActivationConfirm("");
            go("activateLookup");
          }}
        >
          {t("workspace.account.activateAccount")}
        </button>
      </div>
      {providers.length > 0 && <p className="sign-in-or">{t("workspace.account.or")}</p>}
      {providers}
    </SignInCard>;
  }

  const backToSignIn = (
    <button
      type="button"
      className="sign-in-text"
      onClick={() => {
        setPendingActivation(undefined);
        setActivationToken(undefined);
        setActivationInfo(null);
        setActivationCode("");
        setEmployeeId("");
        setActivationPassword("");
        setActivationConfirm("");
        go("address");
      }}
    >
      {t("workspace.account.backToSignIn")}
    </button>
  );

  if (step === "activateLookup") {
    const lookup = () => attempt(async () => {
      const trimmedEmail = email.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        setError("workspace.account.enterEmail");
        return;
      }
      const normalizedCode = activationCode.trim().toUpperCase().replace(/[\s-]+/g, "");
      if (normalizedCode.length !== ACTIVATION_CODE_LENGTH) {
        setError("workspace.account.enterActivationCode");
        return;
      }
      const info = await accountStep<ActivationLookupResponse>(accountRoutes.activateLookup, {
        email: trimmedEmail,
        code: normalizedCode,
      });
      setActivationToken(undefined);
      setActivationCode(normalizedCode);
      setActivationInfo(info);
      setActivationName(info.name);
      setEmployeeId("");
      setActivationPassword("");
      setActivationConfirm("");
      setActivateWithPassword(!passkeysHere());
      go("activateComplete");
    });

    return (
      <SignInCard
        className="own"
        stage="profile"
        title={t("workspace.account.activateTitle")}
        lead={t("workspace.account.activateLookupLead")}
        error={error}
        onSubmit={() => void lookup()}
      >
        <SignInField
          label={t("workspace.account.email")}
          type="email"
          inputMode="email"
          autoComplete="username"
          autoFocus={!email}
          value={email}
          onChange={setEmail}
        />
        <SignInField
          label={t("workspace.account.activationCode")}
          autoComplete="one-time-code"
          autoFocus={Boolean(email)}
          value={activationCode}
          onChange={setActivationCode}
        />
        <div className="sign-in-actions">
          {backToSignIn}
          <button type="submit" className="primary" disabled={busy || !email.trim() || !activationCode.trim()}>
            {t("workspace.account.next")}
          </button>
        </div>
      </SignInCard>
    );
  }

  if (step === "activateComplete" && activationInfo) {
    const canEditName = activationInfo.canEditName !== false;
    const authPayload = activationToken
      ? { token: activationToken }
      : { email: activationInfo.email, code: activationCode };
    const passkeyOptionsPayload = activationToken
      ? { activationToken, name: activationName.trim() }
      : { email: activationInfo.email, activationCode, name: activationName.trim() };

    const completeWithPasskey = () => attempt(async () => {
      if (activationInfo.requireEmployeeId && !employeeId.trim()) {
        setError("workspace.account.enterEmployeeId");
        return;
      }
      const options = await accountStep<PasskeyCreation>(accountRoutes.passkeyCreation, passkeyOptionsPayload);
      const credential = await createPasskey(options);
      activationFinished(await accountStep<AccountStep>(accountRoutes.activateComplete, {
        ...authPayload,
        ...(activationInfo.requireEmployeeId ? { employeeId: employeeId.trim() } : {}),
        ...(canEditName && activationName.trim() ? { name: activationName.trim() } : {}),
        credential,
        passkeyName: t("workspace.account.firstPasskey"),
      }));
    });

    const completeWithPassword = () => attempt(async () => {
      if (activationInfo.requireEmployeeId && !employeeId.trim()) {
        setError("workspace.account.enterEmployeeId");
        return;
      }
      if (activationPassword !== activationConfirm) {
        setError("workspace.account.passwordsDiffer");
        return;
      }
      activationFinished(await accountStep<AccountStep>(accountRoutes.activateComplete, {
        ...authPayload,
        ...(activationInfo.requireEmployeeId ? { employeeId: employeeId.trim() } : {}),
        ...(canEditName && activationName.trim() ? { name: activationName.trim() } : {}),
        password: activationPassword,
      }));
    });

    return (
      <SignInCard
        className="own"
        stage="profile"
        title={t("workspace.account.activateJoinTitle", { organization: activationInfo.workspaceName })}
        lead={t("workspace.account.activateCompleteLead")}
        person={activationInfo.email}
        error={error}
        onSubmit={() => void (activateWithPassword ? completeWithPassword() : completeWithPasskey())}
      >
        {activationInfo.requireEmployeeId && (
          <SignInField
            label={t("workspace.account.employeeId")}
            autoFocus
            value={employeeId}
            onChange={setEmployeeId}
          />
        )}
        {canEditName && (
          <SignInField
            label={t("workspace.account.yourName")}
            autoComplete="name"
            autoFocus={!activationInfo.requireEmployeeId}
            value={activationName}
            onChange={setActivationName}
          />
        )}
        {activateWithPassword ? (
          <>
            <SignInField
              label={t("workspace.account.createPassword")}
              type="password"
              autoComplete="new-password"
              value={activationPassword}
              onChange={setActivationPassword}
              hint={t("workspace.account.passwordHint")}
            />
            <SignInField
              label={t("workspace.account.confirmPassword")}
              type="password"
              autoComplete="new-password"
              value={activationConfirm}
              onChange={setActivationConfirm}
            />
          </>
        ) : (
          <p>{t("workspace.account.passkeyLead")}</p>
        )}
        <div className="sign-in-actions">
          {backToSignIn}
          {passkeysHere() && (
            <button
              type="button"
              className="sign-in-text"
              disabled={busy}
              onClick={() => {
                setError("");
                setActivateWithPassword(!activateWithPassword);
              }}
            >
              {activateWithPassword ? t("workspace.account.usePasskeyInstead") : t("workspace.account.usePasswordInstead")}
            </button>
          )}
          <button type="submit" className="primary" disabled={busy}>
            {activateWithPassword ? t("workspace.account.activateFinish") : t("workspace.account.createPasskey")}
          </button>
        </div>
      </SignInCard>
    );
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
