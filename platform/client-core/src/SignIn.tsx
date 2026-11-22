import { useState } from "react";
import type { SignInMethod } from "@open-workspace/core/api";
import { signInAddress, takeSignInError } from "./account";
import { homeApp } from "./apps";
import { getLocale, localeNames, setLocale, useT } from "./i18n";
import { interfaceLocales } from "./localization";
import { ProductIcon } from "./shell";
import { CircleAlert } from "./ui/icons";

/**
 * What a workspace with accounts shows to someone it does not know yet: the ways of signing in its server
 * reports, one button each. Choosing one leaves for the provider; the server brings the browser back to the
 * address it was on.
 */
export default function SignIn({ methods }: { methods: SignInMethod[] }) {
  const t = useT();
  const [error] = useState(takeSignInError);
  const ways = methods.filter((method) => method.start);
  const other = interfaceLocales().find((locale) => locale !== getLocale());
  return <main className="sign-in">
    <div className="sign-in-card">
      <div>
        <ProductIcon kind={homeApp().id} size={48}/>
        <h1>{t("workspace.signIn")}</h1>
        <p>{t("workspace.toContinueToOpenWorkspace")}</p>
      </div>
      <div className="sign-in-ways">
        {error && <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{t(error)}</p>}
        {ways.map((method) => <a key={method.id} href={signInAddress(method)}>{t("workspace.continueWith", { provider: method.name })}</a>)}
        {!ways.length && <p>{t("workspace.thisWorkspaceHasNoWayOf")}</p>}
      </div>
    </div>
    <footer className="sign-in-foot">
      {other && <button type="button" lang={other} onClick={() => setLocale(other)}>{localeNames[other]}</button>}
    </footer>
  </main>;
}
