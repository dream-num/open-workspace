import { useState } from "react";
import type { PendingInvitation } from "@open-workspace/core/organization";
import type { User } from "@open-workspace/core/api";
import { answerInvitation, signOut } from "./account";
import { Avatar } from "./AccountMenu";
import { homeApp } from "./apps";
import { useT } from "./i18n";
import { errorText, ProductIcon } from "./shell";
import { CircleAlert, MailPlus } from "./ui/icons";

/**
 * What someone sees who signed in and belongs to no organization: who they signed in as, the invitations
 * waiting for them, and the way out. Nothing of the workspace is theirs until an organization takes them in.
 */
export default function NoOrganization({ user, invitations }: { user: User; invitations: PendingInvitation[] }) {
  const t = useT();
  const [failure, setFailure] = useState("");
  const attempt = (work: Promise<unknown>) => void work.catch((error: unknown) => setFailure(errorText(error)));
  return <main className="sign-in">
    <div className="sign-in-card">
      <div>
        <ProductIcon kind={homeApp().id} size={48}/>
        <h1>{t("workspace.noOrganization")}</h1>
        <p>{t("workspace.noOrganizationLead")}</p>
        <p className="sign-in-person"><Avatar user={user} size={24}/>{user.email ?? user.name}</p>
      </div>
      <div className="sign-in-ways">
        {failure && <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{t(failure)}</p>}
        {invitations.length > 0 && <h2>{t("workspace.waitingInvitations")}</h2>}
        {invitations.map((invitation) => <div key={invitation.id} className="sign-in-invitation" role="group" aria-label={t("workspace.invitationTo", { name: invitation.workspaceName })}>
          <MailPlus size={20}/>
          <p>{t("workspace.invitedBy", { name: invitation.invitedByName, organization: invitation.workspaceName })}</p>
          <button type="button" onClick={() => attempt(answerInvitation(invitation.id, false))}>{t("workspace.decline")}</button>
          <button type="button" className="primary" onClick={() => attempt(answerInvitation(invitation.id, true))}>{t("workspace.join")}</button>
        </div>)}
        <button type="button" className="sign-in-out" onClick={() => void signOut()}>{t("workspace.signOut")}</button>
      </div>
    </div>
  </main>;
}
