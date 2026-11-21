import { useState } from "react";
import type { User } from "@open-workspace/core/api";
import { answerInvitation, signOut, switchWorkspace, useSession } from "./account";
import { Avatar } from "./AccountMenu";
import { appName, apps, turnedOff } from "./apps";
import { formFactorChoice, setFormFactor, useFormFactor } from "./formFactor";
import { useT } from "./i18n";
import { appPath, errorText } from "./shell";
import { filesPlace } from "./storage";
import { Building, Check, KeyRound, LogOut, MailPlus, Monitor, Smartphone, X } from "./ui/icons";

/**
 * What the account menu shows once it is opened (AccountMenu.tsx): with accounts, the person who signed in, the
 * organization they work in and the others they belong to, the invitations waiting for them, the apps with access to
 * their account, and where they sign out. A workspace of one's own has one person and no accounts; it says so instead.
 * It loads with the first opening, so that the script every visit starts with stays small.
 */
export default function AccountPanel({ onApps }: { onApps: () => void }) {
  const t = useT();
  const who = useSession();
  const [failure, setFailure] = useState("");
  const withAccounts = Boolean(who?.methods.some((method) => method.start));
  const user: User = who?.principal?.user ?? { id: "local-user", name: "Local user" };
  // The local person's name is a description, so it is said in the reader's language. A real name is not.
  const name = withAccounts ? user.name : t(user.name);
  const current = who?.principal?.workspace;
  const others = (who?.workspaces ?? []).filter((workspace) => workspace.id !== current?.id);
  const invitations = who?.invitations ?? [];
  const attempt = (work: Promise<unknown>) => void work.catch((error: unknown) => setFailure(errorText(error)));
  // On a phone, the desktop arrangement can be asked for, as Google's pages offer "Desktop version", and given up again.
  const form = useFormFactor();
  const fixed = formFactorChoice() !== "auto";
  const switcher = form === "mobile"
    ? <button type="button" className="account-row" onClick={() => setFormFactor("desktop")}><Monitor size={24}/>{t("workspace.desktopVersion")}</button>
    : fixed && <button type="button" className="account-row" onClick={() => setFormFactor("auto")}><Smartphone size={24}/>{t("workspace.mobileVersion")}</button>;
  return (
    <div className="account-panel">
      <button type="button" className="account-close" aria-label={t("workspace.close")} title={t("workspace.close")}><X size={24}/></button>
      <div className="account-person">
        <Avatar user={user} name={name} size={56}/>
        <div>
          <strong>{name}</strong><span>{user.email ?? t(filesPlace().name)}</span>
          {withAccounts && current && <span className="account-organization"><Building size={16}/>{current.name}</span>}
        </div>
      </div>
      {withAccounts && others.length > 0 && <div className="account-group" role="group" aria-label={t("workspace.organizations")}>
        <h3>{t("workspace.switchOrganization")}</h3>
        {current && <span className="account-row current" aria-current="true"><Check size={24}/>{current.name}</span>}
        {others.map((workspace) => <button key={workspace.id} type="button" className="account-row" onClick={() => attempt(switchWorkspace(workspace.id))}>
          <Building size={24}/>{workspace.name}
        </button>)}
      </div>}
      {invitations.map((invitation) => <div key={invitation.id} className="account-invitation" role="group" aria-label={t("workspace.invitationTo", { name: invitation.workspaceName })}>
        <MailPlus size={24}/>
        <p>{t("workspace.invitedBy", { name: invitation.invitedByName, organization: invitation.workspaceName })}</p>
        <div>
          <button type="button" className="account-text" onClick={() => attempt(answerInvitation(invitation.id, false))}>{t("workspace.decline")}</button>
          <button type="button" className="account-text primary" onClick={() => attempt(answerInvitation(invitation.id, true))}>{t("workspace.join")}</button>
        </div>
      </div>)}
      {failure && <p className="account-note" role="alert">{failure}</p>}
      {current && apps().filter((app) => app.account?.() && !turnedOff(app, who?.servicesOff)).map((app) =>
        <a className="account-row" key={app.id} href={appPath(app)}><app.icon size={24}/>{appName(app)}</a>)}
      {withAccounts && <button type="button" className="account-row" onClick={onApps}><KeyRound size={24}/>{t("workspace.appsWithAccess")}</button>}
      {withAccounts
        ? <button type="button" className="account-row" onClick={() => void signOut()}><LogOut size={24}/>{t("workspace.signOut")}</button>
        : <p className="account-note">{t("workspace.thisWorkspaceHasNoAccountsEveryone")}</p>}
      {switcher}
    </div>
  );
}
