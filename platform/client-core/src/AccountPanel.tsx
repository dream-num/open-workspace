import { useEffect, useId, useRef, useState, type ChangeEvent, type CSSProperties } from "react";
import {
  accountCapabilities,
  OWN_ACCOUNTS,
  PROFILE_BIO_MAX,
  type AvatarView,
  type ProfileView,
  type UpdateProfileInput,
} from "@open-workspace/core/accounts";
import type { User } from "@open-workspace/core/api";
import { answerInvitation, refreshSession, signOut, switchWorkspace, useSession } from "./account";
import { Avatar } from "./AccountMenu";
import { appName, apps, turnedOff } from "./apps";
import { AVATAR_ACCEPT, cropAndEncodeAvatar, fetchSelfProfile, type ProfileState } from "./avatar";
import { callCapability } from "./capabilities";
import { formFactorChoice, setFormFactor, useFormFactor } from "./formFactor";
import { useT } from "./i18n";
import { forgetCards } from "./people/directory";
import { appPath, errorText } from "./shell";
import { filesPlace } from "./storage";
import { Building, Check, ImagePlus, Lock, LogOut, MailPlus, Monitor, Pencil, Smartphone, Sparkles, Trash2, X } from "./ui/icons";

const compactButtonStyle: CSSProperties = {
  width: "auto",
  minHeight: "34px",
  padding: "6px 12px",
  gap: "6px",
  border: "1px solid var(--ow-color-outline)",
  borderRadius: "var(--ow-radius-20)",
  background: "transparent",
  color: "var(--ow-color-primary)",
  fontSize: "var(--ow-font-size-13)",
  fontWeight: "var(--ow-font-weight-medium)",
};

const primaryCompactButtonStyle: CSSProperties = {
  ...compactButtonStyle,
  border: "1px solid var(--ow-color-primary)",
  background: "var(--ow-color-primary)",
  color: "var(--ow-color-on-primary)",
};

const lockBadgeStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  padding: "4px 10px",
  borderRadius: "var(--ow-radius-pill)",
  background: "var(--ow-color-surface-tonal)",
  color: "var(--ow-color-on-surface-variant)",
  fontSize: "var(--ow-font-size-12)",
};

/**
 * What the account menu shows once it is opened (AccountMenu.tsx): with accounts, the person who signed in, inline
 * self-service profile editing (raster avatar upload/removal and display name subject to organization policy), the
 * organization they work in and the others they belong to, the invitations waiting for them, the pages modules add
 * for the person's own settings (My agents, with the apps that have access to their account, among them), and where
 * they sign out. A workspace of one's own has one person and no accounts; it says so instead.
 * It loads with the first opening, so that the script every visit starts with stays small.
 */
export default function AccountPanel() {
  const t = useT();
  const who = useSession();
  const nameFieldId = useId();
  const bioFieldId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [failure, setFailure] = useState("");
  const [editing, setEditing] = useState(false);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [profile, setProfile] = useState<ProfileState | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftBio, setDraftBio] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileSaved, setProfileSaved] = useState(false);

  const withAccounts = Boolean(who?.methods.some((method) => method.start || method.id === OWN_ACCOUNTS));
  const user: User = who?.principal?.user ?? { id: "local-user", name: "Local user" };
  // The local person's name is a description, so it is said in the reader's language. A real name is not.
  const name = withAccounts ? user.name : t(user.name);
  const current = who?.principal?.workspace;
  const others = (who?.workspaces ?? []).filter((workspace) => workspace.id !== current?.id);
  const invitations = who?.invitations ?? [];
  const attempt = (work: Promise<unknown>) => void work.catch((error: unknown) => setFailure(errorText(error)));

  const currentId = current?.id;
  useEffect(() => {
    if (!editing || !withAccounts || !currentId) return;
    let live = true;
    setLoadingProfile(true);
    setProfileError("");
    setProfileSaved(false);
    fetchSelfProfile(user)
      .then((loaded) => {
        if (!live) return;
        setProfile(loaded);
        setDraftName(loaded.name);
        setDraftBio(loaded.bio ?? "");
      })
      .finally(() => {
        if (live) setLoadingProfile(false);
      });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, withAccounts, currentId, user.id]);

  const canEditName = profile?.canEditName ?? true;
  const canEditAvatar = profile?.canEditAvatar ?? true;
  const savedName = profile?.name ?? name;
  const savedBio = profile?.bio ?? "";
  const trimmedName = draftName.trim();
  const trimmedBio = draftBio.trim();
  const nameChanged = canEditName && trimmedName !== savedName;
  const bioChanged = trimmedBio !== savedBio;
  const canSaveProfile = (nameChanged || bioChanged) && (!nameChanged || Boolean(trimmedName));
  const previewUser: User = {
    ...user,
    name: profile?.name ?? user.name,
    picture: profile ? profile.picture : user.picture,
  };

  async function saveProfile() {
    if (!canSaveProfile) return;
    const payload: UpdateProfileInput = {
      ...(nameChanged ? { name: trimmedName } : {}),
      ...(bioChanged ? { bio: trimmedBio } : {}),
    };
    setSavingProfile(true);
    setProfileError("");
    setProfileSaved(false);
    try {
      const updated = await callCapability<ProfileView>(accountCapabilities.updateProfile.id, payload);
      setProfile((prev) => ({
        id: updated.id,
        name: updated.name,
        email: updated.email,
        picture: updated.picture,
        bio: updated.bio,
        nameCustomized: updated.nameCustomized,
        avatarCustomized: updated.avatarCustomized,
        canEditName: prev?.canEditName ?? true,
        canEditAvatar: prev?.canEditAvatar ?? true,
      }));
      setDraftName(updated.name);
      setDraftBio(updated.bio ?? "");
      forgetCards();
      setProfileSaved(true);
      await refreshSession();
    } catch (error) {
      setProfileError(errorText(error));
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !canEditAvatar) return;
    setSavingAvatar(true);
    setProfileError("");
    setProfileSaved(false);
    try {
      const encoded = await cropAndEncodeAvatar(file);
      const updated = await callCapability<AvatarView>(accountCapabilities.setAvatar.id, encoded);
      setProfile((prev) => ({
        id: prev?.id ?? user.id,
        name: prev?.name ?? user.name,
        email: prev?.email ?? user.email,
        picture: updated.picture,
        bio: prev?.bio,
        nameCustomized: prev?.nameCustomized ?? false,
        avatarCustomized: updated.avatarCustomized,
        canEditName: prev?.canEditName ?? true,
        canEditAvatar: prev?.canEditAvatar ?? true,
      }));
      forgetCards();
      setProfileSaved(true);
      await refreshSession();
    } catch (error) {
      setProfileError(errorText(error));
    } finally {
      setSavingAvatar(false);
    }
  }

  async function handleRemoveAvatar() {
    if (!canEditAvatar) return;
    setSavingAvatar(true);
    setProfileError("");
    setProfileSaved(false);
    try {
      await callCapability<AvatarView>(accountCapabilities.removeAvatar.id, {});
      setProfile((prev) => ({
        id: prev?.id ?? user.id,
        name: prev?.name ?? user.name,
        email: prev?.email ?? user.email,
        picture: undefined,
        bio: prev?.bio,
        nameCustomized: prev?.nameCustomized ?? false,
        avatarCustomized: false,
        canEditName: prev?.canEditName ?? true,
        canEditAvatar: prev?.canEditAvatar ?? true,
      }));
      forgetCards();
      setProfileSaved(true);
      await refreshSession();
    } catch (error) {
      setProfileError(errorText(error));
    } finally {
      setSavingAvatar(false);
    }
  }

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
        <Avatar user={previewUser} name={profile?.name ?? name} size={56}/>
        <div>
          <strong>{profile?.name ?? name}</strong><span>{user.email ?? t(filesPlace().name)}</span>
          {withAccounts && current && <span className="account-organization"><Building size={16}/>{current.name}</span>}
        </div>
      </div>

      {withAccounts && current && !editing && (
        <button
          type="button"
          className="account-row"
          onClick={(event) => {
            event.stopPropagation();
            setEditing(true);
          }}
        >
          <Pencil size={24}/>{t("workspace.profile.edit")}
        </button>
      )}

      {withAccounts && current && editing && (
        <div
          className="account-group"
          role="region"
          aria-label={t("workspace.profile.edit")}
          onClick={(event) => event.stopPropagation()}
          style={{ padding: "16px", gap: "14px" }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
            <h3 style={{ padding: 0 }}>{t("workspace.profile.edit")}</h3>
            <button
              type="button"
              style={{ ...compactButtonStyle, border: "0", padding: "4px 10px" }}
              onClick={(event) => {
                event.stopPropagation();
                setEditing(false);
                setProfileError("");
                setProfileSaved(false);
              }}
            >
              {t("workspace.profile.done")}
            </button>
          </div>

          {loadingProfile ? (
            <p className="account-note" role="status" style={{ margin: 0 }}>{t("workspace.profile.loading")}</p>
          ) : (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: "14px" }}>
                <Avatar user={previewUser} name={draftName || name} size={56}/>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={AVATAR_ACCEPT}
                    aria-label={t("workspace.profile.uploadPhoto")}
                    style={{ display: "none" }}
                    onChange={(event) => void handleFileSelected(event)}
                  />
                  {canEditAvatar ? (
                    <>
                      <button
                        type="button"
                        disabled={savingAvatar}
                        style={compactButtonStyle}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <ImagePlus size={16}/>{savingAvatar ? t("workspace.profile.saving") : t("workspace.profile.uploadPhoto")}
                      </button>
                      {(profile?.picture || user.picture) && (
                        <button
                          type="button"
                          disabled={savingAvatar}
                          style={{ ...compactButtonStyle, color: "var(--ow-color-error)", borderColor: "var(--ow-color-outline-variant)" }}
                          onClick={() => void handleRemoveAvatar()}
                        >
                          <Trash2 size={16}/>{t("workspace.profile.removePhoto")}
                        </button>
                      )}
                    </>
                  ) : (
                    <span style={lockBadgeStyle}><Lock size={14}/>{t("workspace.profile.managedByOrg")}</span>
                  )}
                </div>
              </div>

              <div style={{ display: "grid", gap: "6px" }}>
                <label
                  htmlFor={nameFieldId}
                  style={{ fontSize: "var(--ow-font-size-13)", color: "var(--ow-color-on-surface-variant)" }}
                >
                  {t("workspace.profile.displayName")}
                </label>
                <input
                  id={nameFieldId}
                  type="text"
                  maxLength={100}
                  value={draftName}
                  disabled={!canEditName || savingProfile}
                  onChange={(event) => {
                    setDraftName(event.target.value);
                    setProfileSaved(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && canSaveProfile) {
                      event.preventDefault();
                      void saveProfile();
                    }
                  }}
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    minWidth: 0,
                    height: "36px",
                    padding: "0 12px",
                    border: "1px solid var(--ow-color-outline)",
                    borderRadius: "var(--ow-radius-8)",
                    background: canEditName ? "var(--ow-color-surface)" : "var(--ow-color-surface-tonal)",
                    color: "var(--ow-color-on-surface)",
                    font: "inherit",
                    fontSize: "var(--ow-font-size-14)",
                  }}
                />
                {!canEditName && (
                  <span style={lockBadgeStyle}><Lock size={14}/>{t("workspace.profile.managedByOrg")}</span>
                )}
              </div>

              <div style={{ display: "grid", gap: "6px" }}>
                <label
                  htmlFor={bioFieldId}
                  style={{ fontSize: "var(--ow-font-size-13)", color: "var(--ow-color-on-surface-variant)" }}
                >
                  {t("workspace.profile.bio")}
                </label>
                <input
                  id={bioFieldId}
                  type="text"
                  maxLength={PROFILE_BIO_MAX}
                  value={draftBio}
                  placeholder={t("workspace.profile.bioPlaceholder")}
                  disabled={savingProfile}
                  onChange={(event) => {
                    setDraftBio(event.target.value);
                    setProfileSaved(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && canSaveProfile) {
                      event.preventDefault();
                      void saveProfile();
                    }
                  }}
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    minWidth: 0,
                    height: "36px",
                    padding: "0 12px",
                    border: "1px solid var(--ow-color-outline)",
                    borderRadius: "var(--ow-radius-8)",
                    background: "var(--ow-color-surface)",
                    color: "var(--ow-color-on-surface)",
                    font: "inherit",
                    fontSize: "var(--ow-font-size-14)",
                  }}
                />
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  disabled={savingProfile || !canSaveProfile}
                  style={primaryCompactButtonStyle}
                  onClick={() => void saveProfile()}
                >
                  {savingProfile ? t("workspace.profile.saving") : t("workspace.profile.save")}
                </button>
              </div>

              {profileError && (
                <p role="alert" style={{ margin: 0, fontSize: "var(--ow-font-size-13)", color: "var(--ow-color-error)" }}>
                  {t(profileError)}
                </p>
              )}
              {profileSaved && !profileError && (
                <p role="status" style={{ margin: 0, fontSize: "var(--ow-font-size-13)", color: "var(--ow-color-primary)" }}>
                  {t("workspace.profile.saved")}
                </p>
              )}
            </>
          )}
        </div>
      )}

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
          <button type="button" className="account-text" onClick={() => attempt(answerInvitation(invitation, false))}>{t("workspace.decline")}</button>
          <button type="button" className="account-text primary" onClick={() => attempt(answerInvitation(invitation, true))}>{t("workspace.join")}</button>
        </div>
      </div>)}
      {failure && <p className="account-note" role="alert">{failure}</p>}
      {withAccounts && current && (
        <a className="account-row" href="#/onboarding"><Sparkles size={24}/>{t("workspace.onboarding.menuEntry")}</a>
      )}
      {current && apps().filter((app) => app.account?.(current) && !turnedOff(app, who?.servicesOff) && (!app.requiresModel || Boolean(who?.modelsConfigured))).map((app) =>
        <a className="account-row" key={app.id} href={appPath(app)}><app.icon size={24}/>{appName(app)}</a>)}
      {withAccounts
        ? <button type="button" className="account-row" onClick={() => void signOut()}><LogOut size={24}/>{t("workspace.signOut")}</button>
        : <p className="account-note">{t("workspace.thisWorkspaceHasNoAccountsEveryone")}</p>}
      {switcher}
    </div>
  );
}
