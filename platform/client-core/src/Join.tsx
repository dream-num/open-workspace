import { LoadingBar } from "./ui/LoadingBar";
import { useBrand } from "./brand";
import { useEffect, useState } from "react";
import { accountRoutes, type AccountStep, type LinkSummary, type PasskeyCreation } from "@open-workspace/core/accounts";
import type { User } from "@open-workspace/core/api";
import type { WorkspaceSummary } from "@open-workspace/core/organization";
import { useT } from "./i18n";
import { accountStep, createPasskey, failureText, passkeysHere, RESET_TICKET } from "./own-account";
import { SignInCard, SignInField } from "./SignInCard";

/*
 * The pages a link opens (K7): an invitation or the first administrator's set-up link makes an account once, with a
 * passkey first and a password as the other way (ACC-002, ACC-004); someone signed in joins with the account they
 * have; a recovery link signs its person in once and leads to Signing in and security (ACC-005).
 */

function useLink(token: string) {
  const [summary, setSummary] = useState<LinkSummary | null>();
  useEffect(() => {
    let live = true;
    accountStep<LinkSummary>(accountRoutes.link, { token }).then((answer) => { if (live) setSummary(answer); }, () => { if (live) setSummary(null); });
    return () => { live = false; };
  }, [token]);
  return summary;
}

const home = () => {
  window.location.assign(window.location.pathname + "#/");
  window.location.reload();
};

/** An invitation or set-up link: make the account, or join with the one signed in. */
export default function Join({ token, user }: { token: string; user?: User }) {
  const t = useT();
  const product = useBrand()?.productName ?? t("workspace.brand.name");
  const summary = useLink(token);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [withPassword, setWithPassword] = useState(!passkeysHere());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function attempt(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await work(); } catch (failure) { setError(failureText(failure)); } finally { setBusy(false); }
  }

  if (summary === undefined) return <main><LoadingBar label={t("workspace.account.openingLink")}/></main>;
  if (summary === null || summary.kind === "recovery") {
    return <SignInCard title={t("workspace.account.linkEnded")} lead={t("workspace.account.used")}>
      <button type="button" className="primary" onClick={home}>{t("workspace.account.toSignIn")}</button>
    </SignInCard>;
  }
  const title = summary.kind === "invitation" ? t("workspace.account.joinTitle", { organization: summary.workspaceName }) : t("workspace.account.setupTitle");
  const lead = summary.kind === "invitation" ? t("workspace.account.invitedLead", { name: summary.invitedByName, product }) : t("workspace.account.setupLead");

  if (user) {
    const join = () => attempt(async () => {
      const { workspace } = await accountStep<{ workspace: WorkspaceSummary }>(accountRoutes.join, { token });
      window.history.replaceState(null, "", window.location.pathname + "#/welcome/" + encodeURIComponent(workspace.id));
      window.location.reload();
    });
    return <SignInCard title={title} lead={lead} person={user.email ?? user.name} error={error} stage="profile">
      {summary.kind === "invitation" && <button type="button" className="primary" disabled={busy} onClick={() => void join()}>{t("workspace.join")}</button>}
      {summary.kind === "setup" && <p>{t("workspace.account.signedInAlready")}</p>}
    </SignInCard>;
  }
  if (summary.accountExists) {
    return <SignInCard title={title} lead={t("workspace.account.signInToJoin")} person={summary.email} stage="profile">
      <button type="button" className="primary" onClick={() => window.location.reload()}>{t("workspace.signIn")}</button>
    </SignInCard>;
  }

  const created = (answer: AccountStep) => {
    if (answer.step !== "done") return;
    if (!answer.joinedWorkspace) return home();
    // Reload in the joined organization without leaving the consumed one-use link in history.
    window.history.replaceState(null, "", window.location.pathname + "#/welcome/" + encodeURIComponent(answer.joinedWorkspace));
    window.location.reload();
  };
  const withPasskey = () => attempt(async () => {
    if (!name.trim()) { setError("workspace.account.enterName"); return; }
    const options = await accountStep<PasskeyCreation>(accountRoutes.passkeyCreation, { token, name: name.trim() });
    created(await accountStep<AccountStep>(accountRoutes.create, { token, name: name.trim(), credential: await createPasskey(options), passkeyName: t("workspace.account.firstPasskey") }));
  });
  const withChosen = () => attempt(async () => {
    if (!name.trim()) { setError("workspace.account.enterName"); return; }
    if (password !== confirm) { setError("workspace.account.passwordsDiffer"); return; }
    created(await accountStep<AccountStep>(accountRoutes.create, { token, name: name.trim(), password }));
  });
  return <SignInCard className="own" title={title} lead={lead} person={summary.email} error={error} stage="profile" onSubmit={() => void (withPassword ? withChosen() : withPasskey())}>
    <SignInField label={t("workspace.account.yourName")} autoComplete="name" autoFocus value={name} onChange={setName}/>
    {withPassword && <>
      <SignInField label={t("workspace.account.createPassword")} type="password" autoComplete="new-password" value={password} onChange={setPassword} hint={t("workspace.account.passwordHint")}/>
      <SignInField label={t("workspace.account.confirmPassword")} type="password" autoComplete="new-password" value={confirm} onChange={setConfirm}/>
    </>}
    {!withPassword && <p>{t("workspace.account.passkeyLead")}</p>}
    <div className="sign-in-actions">
      {passkeysHere() && <button type="button" className="sign-in-text" onClick={() => { setError(""); setWithPassword(!withPassword); }}>
        {withPassword ? t("workspace.account.usePasskeyInstead") : t("workspace.account.usePasswordInstead")}
      </button>}
      <button type="submit" className="primary" disabled={busy}>{withPassword ? t("workspace.account.createAccount") : t("workspace.account.createPasskey")}</button>
    </div>
  </SignInCard>;
}

/** A recovery link: signs its person in once, then Signing in and security, where they add a way in again. */
export function Recover({ token }: { token: string }) {
  const t = useT();
  const summary = useLink(token);
  const [ticket, setTicket] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function attempt(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await work(); } catch (failure) { setError(failureText(failure)); } finally { setBusy(false); }
  }
  const finished = (answer: AccountStep) => {
    if (answer.step === "code") { setTicket(answer.ticket); return; }
    if (answer.reset) sessionStorage.setItem(RESET_TICKET, answer.reset);
    window.location.assign(window.location.pathname + "#/security");
    window.location.reload();
  };
  if (summary === undefined) return <main><LoadingBar label={t("workspace.account.openingLink")}/></main>;
  if (summary === null || summary.kind !== "recovery") {
    return <SignInCard title={t("workspace.account.linkEnded")} lead={t("workspace.account.used")}>
      <button type="button" className="primary" onClick={home}>{t("workspace.account.toSignIn")}</button>
    </SignInCard>;
  }
  if (ticket) {
    return <SignInCard title={t("workspace.account.twoStep")} lead={t("workspace.account.twoStepLead")} error={error}
      onSubmit={() => void attempt(async () => finished(await accountStep<AccountStep>(accountRoutes.code, { ticket, code: code.trim() })))}>
      <SignInField label={t("workspace.account.enterCode")} autoComplete="one-time-code" autoFocus value={code} onChange={setCode}/>
      <div className="sign-in-actions"><button type="submit" className="primary" disabled={busy || !code.trim()}>{t("workspace.account.next")}</button></div>
    </SignInCard>;
  }
  return <SignInCard title={t("workspace.account.recoverTitle")} lead={t("workspace.account.recoverLead", { name: summary.name })} error={error}>
    <button type="button" className="primary" disabled={busy} onClick={() => void attempt(async () => finished(await accountStep<AccountStep>(accountRoutes.linkSignIn, { token })))}>
      {t("workspace.account.continue")}
    </button>
  </SignInCard>;
}

