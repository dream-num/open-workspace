import { Fragment, useEffect, useState, type FormEvent } from "react";
import { routes } from "@open-workspace/core/api";
import type { User } from "@open-workspace/core/api";
import type { GrantDuration } from "@open-workspace/core/grant";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import { signOut } from "./account";
import { Avatar } from "./AccountMenu";
import { homeApp } from "./apps";
import { getLocale, translateParts, useT } from "./i18n";
import { ProductIcon } from "./shell";
import { embedded, UserText } from "./text";
import { Checkbox } from "./ui/Checkbox";
import { CircleAlert, FileText, Folder, Info, ShieldCheck } from "./ui/icons";

/*
 * Where a person answers an app that asks for access to their account (K1; modules/identity/server/apps.ts), after
 * Google's consent screen: the app's name, the account and organization it would act in, what it would be able to
 * do, and Cancel or Allow. `#/authorize?…` carries an app's authorization request; `#/device` takes the code a
 * program without a browser shows, such as the command line, and then asks the same question.
 *
 * The page names the account that is signed in and the organization the grant is for, and lets the person change
 * either before answering (AGF-030, decision 0056): another account by signing out and in again, which comes back
 * here; another of their organizations from the list, which asks the server again, since what an app may be given
 * differs between organizations. The answer carries the account and the organization that were on the screen, and
 * the server takes no approval without them. Nothing but the request's own parameters is read from the address.
 *
 * A tool an organization's administrators registered as a sign-in app (K8) asks to sign the person in instead: the
 * page says "Sign in to {app}", names the app's organization, which cannot be changed, and lists the details the app
 * would receive. Once the person allowed it, the page answers for them without asking, unless the tool asked to be
 * asked again; a tool that wants a sign-in newer than the session's has the person sign in again first.
 */

type Asked = ConsentRequestView;
/** The parameters of an authorization request. Whatever else the address carries is not part of the request. */
const requestParameters = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "resource", "authorization_details", "nonce", "prompt", "max_age", "auth_after"];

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
  // The organization the person chose here; until they choose, the server says which one their session works in.
  const [organization, setOrganization] = useState<string>();
  const [asked, setAsked] = useState<Asked>();
  const [selected, setSelected] = useState<(GrantDuration | undefined)[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState<"approved" | "declined">();

  // An app's request is asked about at once; a device's once its code is in.
  useEffect(() => {
    if (!device) setRequest(Object.fromEntries(Object.entries(params).filter(([name]) => requestParameters.includes(name))));
  }, [device, query]);
  useEffect(() => {
    if (!request) return;
    let live = true;
    setError("");
    setAsked(undefined);
    void post<Asked>(routes.oauthRequest, { ...request, ...(organization ? { workspace: organization } : {}) }).then((answer) => {
      if (live) {
        setSelected(answer.items?.map(() => undefined) ?? []);
        setAsked(answer);
      }
    })
      .catch((failure: unknown) => { if (live) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { live = false; };
  }, [request, organization]);
  // A tool the person allowed already signs them in without asking again, as Google's does.
  useEffect(() => {
    if (asked?.signIn && asked.granted && !asked.reauthenticate && !asked.refusal) void answer(true);
  }, [asked]);

  async function answer(approve: boolean) {
    if (!request || !asked) return;
    setBusy(true);
    try {
      // The answer is for the account and the organization that are on the screen.
      const done = await post<{ redirect?: string; approved?: boolean }>(routes.oauthConsent, {
        ...request, approve, account: asked.person.id, workspace: asked.workspace.id,
        ...(asked.items ? { selected: selected.flatMap((duration, index) => duration ? [{ index, duration }] : []) } : {}),
      });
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
    openid: t("workspace.consentOpenid"), profile: t("workspace.consentProfile"), email: t("workspace.consentEmail"),
    groups: t("workspace.consentGroups", { name: asked?.workspace.name ?? "" }),
  };
  const durationLabel = (value: GrantDuration) => value === "once" ? t("workspace.grantOnce")
    : value === "until_revoked" ? t("workspace.grantUntilRevoked") : t("workspace.grantDays", { count: Number(value.slice(1, -1)) });
  function choose(index: number, duration?: GrantDuration) {
    setSelected(previous => previous.map((value, i) => i === index ? duration : value));
  }
  const items = asked?.items;
  const count = selected.filter(Boolean).length;
  function actionPhrases(item: NonNullable<Asked["items"]>[number], form: "row" | "allow") {
    const { kind, id } = item.detail.resource;
    const key = id ? `workspace.grantNamed.${kind}` : `workspace.grantEvery.${kind}`;
    const noun = t(key);
    const resource = item.resourceName ?? (noun !== key ? noun
      : t(id ? "workspace.grantUnnamed" : "workspace.grantAllResources"));
    return item.detail.actions.map(act => {
      const key = `workspace.grantAct.${act}`;
      const params = { form, resource: embedded(resource) };
      const text = t(key, params);
      return text === key ? { key: "workspace.grantAct.other", resource, text: t("workspace.grantAct.other", params) }
        : { key, resource, text };
    });
  }
  const list = new Intl.ListFormat(getLocale(), { type: "conjunction" });
  function rowLabel(item: NonNullable<Asked["items"]>[number]) {
    const phrases = actionPhrases(item, "row");
    let index = 0;
    return list.formatToParts(phrases.map(phrase => phrase.text)).map(part => {
      if (part.type === "literal") return part.value;
      const { key, resource } = phrases[index++];
      return <Fragment key={index}>{translateParts(key, { form: "row", resource: <strong key="resource"><UserText>{resource}</UserText></strong> })}</Fragment>;
    });
  }
  function approvalText() {
    if (!items || !count) return t("workspace.allow");
    if (count > 1) return t("workspace.grantAllowItems", { count });
    const index = selected.findIndex(Boolean);
    const duration = selected[index]!;
    const action = list.format(actionPhrases(items[index], "allow").map(phrase => phrase.text));
    if (duration === "once") return t("workspace.grantAllowOnce", { action });
    if (duration === "until_revoked") return t("workspace.grantAllowUntilRevoked", { action });
    return t("workspace.grantAllowDays", { action, count: Number(duration.slice(1, -1)) });
  }
  const signIn = asked?.signIn === true;
  const heading = finished === "approved" ? t("workspace.consentDone") : finished === "declined" ? t("workspace.consentDeclined")
    : asked ? t(signIn ? "workspace.consentSignInTo" : "workspace.consentAsks", { app: asked.app.name }) : device ? t("workspace.connectADevice") : t("workspace.signIn");
  // Allowed already: the answer is on its way, and the page says so instead of asking.
  const answering = signIn && asked?.granted && !asked.reauthenticate && !asked.refusal && !error;

  const selecting = items && !finished && !asked?.refusal;

  const organizationField = asked && <div className="consent-organization">
    <label htmlFor="consent-organization">{t("workspace.consentOrganization")}</label>
    {asked.workspaces.length > 1
      ? <select id="consent-organization" value={asked.workspace.id} disabled={busy} onChange={(event) => setOrganization(event.target.value)}>
        {asked.workspaces.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
      : <output id="consent-organization">{asked.workspace.name}</output>}
    <p className="consent-note">{t(signIn ? "workspace.consentSignInOnly" : "workspace.consentOrganizationOnly", { app: asked.app.name, organization: asked.workspace.name })}</p>
  </div>;

  return <main className="sign-in">
    <div className={selecting ? "sign-in-card consent consent-grants" : "sign-in-card consent"}>
      {selecting && <header><ProductIcon kind={homeApp().id} size={20}/>{t("workspace.signIn")}</header>}
      <div>
        {!selecting && <ProductIcon kind={homeApp().id} size={48}/>}
        <h1>{heading}</h1>
        {asked && !finished && <p>{t("workspace.consentIn", { name: asked.workspace.name })}</p>}
        {finished && <p>{t(device ? "workspace.consentBackToDevice" : "workspace.consentClose")}</p>}
        <p className="sign-in-person" aria-label={t("workspace.consentAccount", { account: user.email ?? user.name })}><Avatar user={user} size={24}/>{user.email ?? user.name}</p>
        {!finished && <button type="button" className="consent-other" disabled={busy} onClick={() => void signOut()}>{t("workspace.consentUseAnotherAccount")}</button>}
        {selecting && organizationField}
      </div>
      <div className="sign-in-ways">
        {error && <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{error}</p>}
        {device && !request && <form className="consent-code" onSubmit={submitCode}>
          <label htmlFor="consent-code">{t("workspace.enterTheCode")}</label>
          <input id="consent-code" value={code} autoFocus autoComplete="off" spellCheck={false} onChange={(event) => setCode(event.target.value)}/>
          <div className="consent-actions"><button type="submit" className="primary" disabled={!code.trim()}>{t("workspace.next")}</button></div>
        </form>}
        {answering && <p role="status">{t("workspace.consentSigningIn", { app: asked.app.name })}</p>}
        {asked && !finished && !answering && asked.reauthenticate && !asked.refusal && <>
          <p>{t("workspace.consentSignInAgain", { app: asked.app.name })}</p>
          <div className="consent-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => void answer(false)}>{t("workspace.cancel")}</button>
            <button type="button" className="primary" disabled={busy} onClick={() => void signOut()}>{t("workspace.next")}</button>
          </div>
        </>}
        {asked && !finished && !answering && !(asked.reauthenticate && !asked.refusal) && <>
          {!selecting && organizationField}
          {asked.refusal ? <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{asked.refusal}</p> : <>
            {items ? <>
              <div className="consent-notice"><Info size={20}/><p>{t("workspace.grantNotice")}</p></div>
              <h2>{translateParts("workspace.grantSelect", { app: <strong key="app"><UserText>{asked.app.name}</UserText></strong> })}</h2>
              <label className="sign-in-check"><Checkbox disabled={busy} checked={count === items.length} indeterminate={count > 0 && count < items.length}
                onChange={event => setSelected(event.target.checked ? items.map((item, i) => selected[i] ?? item.duration) : items.map(() => undefined))}/>
                {t("workspace.grantSelectAll")}
              </label>
              <ul className="consent-items">
                {items.map((item, index) => {
                  const { detail, resourceName, confirm, duration, choices } = item;
                  const { kind, id } = detail.resource;
                  const Icon = kind.endsWith(".folder") ? Folder : kind.endsWith(".file") ? FileText : ShieldCheck;
                  const reference = [resourceName, kind, id].filter(Boolean).map(value => embedded(value!)).join(" · ");
                  return <li key={index}>
                    <Icon size={22}/>
                    <div>
                      <label htmlFor={`grant-${index}`}>{rowLabel(item)}</label>
                      <details><summary>{t("workspace.grantDetails")}</summary>
                        <p>{t("workspace.grantActions", { acts: detail.actions.join(", ") })}</p>
                        <p>{t("workspace.grantResource", { resource: reference })}</p>
                        <p>{detail.audience === "organization" ? t("workspace.grantInside") : detail.audience
                          ? t("workspace.grantRecipients", { names: detail.audience.map(embedded).join(", ") }) : t("workspace.grantNoAudience")}</p>
                        <p>{t(confirm ? "workspace.grantConfirm" : "workspace.grantNoConfirm")}</p>
                      </details>
                      {selected[index] && <label className="consent-duration">{t("workspace.grantDuration")}
                        <select value={selected[index]} disabled={busy} onChange={event => choose(index, event.target.value as GrantDuration)}>
                          {choices.map(value => <option key={value} value={value}>{durationLabel(value)}</option>)}
                        </select>
                      </label>}
                    </div>
                    <Checkbox id={`grant-${index}`} checked={Boolean(selected[index])} disabled={busy}
                      onChange={event => choose(index, event.target.checked ? duration : undefined)}/>
                  </li>;
                })}
              </ul>
            </> : <>
              <h2>{t(signIn ? "workspace.consentWillShare" : "workspace.consentWillAllow", { app: asked.app.name })}</h2>
              <ul className="consent-scopes">
                {asked.scopes.map((scope) => <li key={scope}><ShieldCheck size={20}/>{scopeText[scope] ?? scope}</li>)}
              </ul>
            </>}
            <p className="consent-note">{t("workspace.consentTrust", { app: asked.app.name })}</p>
          </>}
          <div className="consent-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => void answer(false)}>{t("workspace.cancel")}</button>
            {!asked.refusal && <button type="button" className="primary" disabled={busy || Boolean(asked.items && !selected.some(Boolean))} onClick={() => void answer(true)}>{approvalText()}</button>}
          </div>
        </>}
      </div>
    </div>
  </main>;
}
