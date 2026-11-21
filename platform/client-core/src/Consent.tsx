import { useEffect, useState, type FormEvent } from "react";
import { routes } from "@open-workspace/core/api";
import type { User } from "@open-workspace/core/api";
import { Avatar } from "./AccountMenu";
import { homeApp } from "./apps";
import { useT } from "./i18n";
import { ProductIcon } from "./shell";
import { CircleAlert, ShieldCheck } from "./ui/icons";

/*
 * Where a person answers an app that asks for access to their account (K1; modules/identity/server/apps.ts), after
 * Google's consent screen: the app's name, the account and organization it would act in, what it would be able to
 * do, and Cancel or Allow. `#/authorize?…` carries an app's authorization request; `#/device` takes the code a
 * program without a browser shows, such as the command line, and then asks the same question.
 */

interface Asked {
  app: { id: string; name: string; uri?: string };
  workspace: { id: string; name: string };
  person: { name: string; email?: string };
  scopes: string[];
  refusal?: string;
}

const at = (path: string) => window.location.origin + path;
async function post<T>(path: string, body: object): Promise<T> {
  const response = await fetch(at(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.message ?? response.statusText);
  return answer as T;
}

export default function Consent({ route, user }: { route: string; user: User }) {
  const t = useT();
  const [path, query = ""] = route.split("?");
  const params = Object.fromEntries(new URLSearchParams(query));
  const device = path === "/device";
  const [code, setCode] = useState(params.code ?? "");
  const [request, setRequest] = useState<Record<string, string> | { userCode: string }>();
  const [asked, setAsked] = useState<Asked>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState<"approved" | "declined">();

  // An app's request is asked about at once; a device's once its code is in.
  useEffect(() => { if (!device) setRequest(params); }, [device, query]);
  useEffect(() => {
    if (!request) return;
    let live = true;
    setError("");
    void post<Asked>(routes.oauthRequest, request).then((answer) => { if (live) setAsked(answer); })
      .catch((failure: unknown) => { if (live) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { live = false; };
  }, [request]);

  async function answer(approve: boolean) {
    if (!request) return;
    setBusy(true);
    try {
      const done = await post<{ redirect?: string; approved?: boolean }>(routes.oauthConsent, { ...request, approve });
      if (done.redirect) {
        window.location.assign(done.redirect);
        return;
      }
      setFinished(done.approved ? "approved" : "declined");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }
  function submitCode(event: FormEvent) {
    event.preventDefault();
    if (code.trim()) setRequest({ userCode: code.trim() });
  }

  const scopeText: Record<string, string> = {
    read: t("workspace.consentRead"), write: t("workspace.consentWrite"), administer: t("workspace.consentAdminister", { name: asked?.workspace.name ?? "" }),
  };
  const heading = finished === "approved" ? t("workspace.consentDone") : finished === "declined" ? t("workspace.consentDeclined")
    : asked ? t("workspace.consentAsks", { app: asked.app.name }) : device ? t("workspace.connectADevice") : t("workspace.signIn");

  return <main className="sign-in">
    <div className="sign-in-card consent">
      <div>
        <ProductIcon kind={homeApp().id} size={48}/>
        <h1>{heading}</h1>
        {asked && !finished && <p>{t("workspace.consentIn", { name: asked.workspace.name })}</p>}
        {finished && <p>{t(device ? "workspace.consentBackToDevice" : "workspace.consentClose")}</p>}
        <p className="sign-in-person"><Avatar user={user} size={24}/>{user.email ?? user.name}</p>
      </div>
      <div className="sign-in-ways">
        {error && <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{error}</p>}
        {device && !request && <form className="consent-code" onSubmit={submitCode}>
          <label htmlFor="consent-code">{t("workspace.enterTheCode")}</label>
          <input id="consent-code" value={code} autoFocus autoComplete="off" spellCheck={false} onChange={(event) => setCode(event.target.value)}/>
          <div className="consent-actions"><button type="submit" className="primary" disabled={!code.trim()}>{t("workspace.next")}</button></div>
        </form>}
        {asked && !finished && <>
          {asked.refusal ? <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{asked.refusal}</p> : <>
            <h2>{t("workspace.consentWillAllow", { app: asked.app.name })}</h2>
            <ul className="consent-scopes">
              {asked.scopes.map((scope) => <li key={scope}><ShieldCheck size={20}/>{scopeText[scope] ?? scope}</li>)}
            </ul>
            <p className="consent-note">{t("workspace.consentTrust", { app: asked.app.name })}</p>
          </>}
          <div className="consent-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => void answer(false)}>{t("workspace.cancel")}</button>
            {!asked.refusal && <button type="button" className="primary" disabled={busy} onClick={() => void answer(true)}>{t("workspace.allow")}</button>}
          </div>
        </>}
      </div>
    </div>
  </main>;
}
