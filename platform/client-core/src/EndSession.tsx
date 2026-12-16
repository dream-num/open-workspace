import { useBrand } from "./brand";
import { useState } from "react";
import type { User } from "@open-workspace/core/api";
import { signInServiceRoutes } from "@open-workspace/core/sign-in-service";
import { Avatar } from "./AccountMenu";
import { useT } from "./i18n";
import { WorkspaceMark } from "./shell";
import { CircleAlert } from "./ui/icons";

/*
 * Where a person answers a tool that asks to sign them out of the workspace (K8, RP-Initiated Logout 1.0), when the
 * tool's request did not carry an ID token the workspace issued for them: anyone could link to signing out, so the
 * person says whether to. The server sends the browser here with the parameters it checked, and takes the answer only
 * from this page; it sends the browser back only to an address the tool registered.
 */

const parameters = ["client_id", "post_logout_redirect_uri", "state"];

export default function EndSession({ route, user }: { route: string; user: User }) {
  const t = useT();
  const product = useBrand()?.productName ?? t("workspace.brand.name");
  const query = new URLSearchParams(route.split("?")[1] ?? "");
  const request = Object.fromEntries([...query].filter(([name]) => parameters.includes(name)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function signOut() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(window.location.origin + signInServiceRoutes.logout, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...request, confirm: true }),
      });
      const answer = await response.json().catch(() => ({})) as { redirect?: string; message?: string };
      if (!response.ok || !answer.redirect) throw new Error(answer.message ?? "");
      window.location.assign(answer.redirect);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : t("workspace.endSessionFailed"));
      setBusy(false);
    }
  }

  return <main className="sign-in">
    <div className="sign-in-card consent">
      <div>
        <WorkspaceMark size={48}/>
        <h1>{t("workspace.endSessionTitle", { product })}</h1>
        <p>{t("workspace.endSessionLead", { product })}</p>
        <p className="sign-in-person" aria-label={t("workspace.consentAccount", { account: user.email ?? user.name })}><Avatar user={user} size={24}/>{user.email ?? user.name}</p>
      </div>
      <div className="sign-in-ways">
        {error && <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{error}</p>}
        <p className="consent-note">{t("workspace.endSessionNote", { product })}</p>
        <div className="consent-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => window.location.assign("#/")}>{t("workspace.endSessionStay")}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void signOut()}>{t("workspace.endSessionSignOut")}</button>
        </div>
      </div>
    </div>
  </main>;
}
