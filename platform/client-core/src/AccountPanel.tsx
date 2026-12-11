import { useEffect, useId, useRef, useState, type ChangeEvent, type CSSProperties } from "react";
import {
  accountCapabilities,
  PROFILE_BIO_MAX,
  type AvatarView,
  type ProfileView,
  type UpdateProfileInput,
} from "@open-workspace/core/accounts";
import type { User } from "@open-workspace/core/api";
import { answerInvitation, refreshSession, signOut, switchWorkspace, useSession } from "./account";
import { groupAccountApps, useAccountApps } from "./account-apps";
import { Avatar } from "./AccountMenu";
import type { AppManifest } from "./apps";
import { AVATAR_ACCEPT, cropAndEncodeAvatar, fetchSelfProfile, type ProfileState } from "./avatar";
import { callCapability } from "./capabilities";
import { openFeedbackDialog } from "./feedback/trigger";
import { formFactorChoice, setFormFactor, useFormFactor } from "./formFactor";
import { useT } from "./i18n";
import { forgetCards } from "./people/directory";
import {
  accountDisplayName,
  formatIdentityDetails,
  hasWorkspaceAccounts,
  refreshSelfIdentity,
  useSelfIdentity,
  workspaceRoleMessage,
} from "./self-identity";
import { AppDisplayName, appPath, errorText, ProductIcon } from "./shell";
import { filesPlace } from "./storage";
import {
  Building,
  Check,
  ChevronRight,
  CircleHelp,
  Compass,
  ImagePlus,
  Lock,
  LogOut,
  MailPlus,
  MessageSquarePlus,
  Monitor,
  Pencil,
  Smartphone,
  Sparkles,
  Trash2,
  X,
} from "./ui/icons";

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

function AccountAppIcon({ app, size = 20 }: { app: AppManifest; size?: number }) {
  if (app.Mark) {
    return <span className="account-app-mark" style={{ width: size, height: size }} aria-hidden><app.Mark size={size}/></span>;
  }
  return <ProductIcon kind={app.id} size={size}/>;
}

/**
 * What the account menu shows once it is opened (AccountMenu.tsx): a compact identity card, a top quick-action strip
 * (Edit profile, Personal setup, Settings), inline self-service profile editing, grouped preference and AI/agent cards
 * with trailing chevrons, organization switching and invitations, and a clean footer action bar for signing out.
 * It loads with the first opening, so that the script every visit starts with stays small.
 */
export default function AccountPanel() {
  const t = useT();
  const who = useSession();
  const accountApps = useAccountApps();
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

  const withAccounts = hasWorkspaceAccounts(who);
  const user: User = who?.principal?.user ?? { id: "local-user", name: "Local user" };
  // The local person's name is a description, so it is said in the reader's language. A real name is not.
  const name = accountDisplayName(user, withAccounts, t);
  const current = who?.principal?.workspace;
  const roleKey = workspaceRoleMessage(current?.role);
  const roleLabel = roleKey ? t(roleKey) : undefined;
  const selfIdentity = useSelfIdentity(who);
  const detailLine = formatIdentityDetails(selfIdentity);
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
      refreshSelfIdentity();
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
      refreshSelfIdentity();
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
      refreshSelfIdentity();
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
    ? <button type="button" className="account-footer-action" onClick={() => setFormFactor("desktop")}><Monitor size={18}/>{t("workspace.desktopVersion")}</button>
    : fixed && <button type="button" className="account-footer-action" onClick={() => setFormFactor("auto")}><Smartphone size={18}/>{t("workspace.mobileVersion")}</button>;

  // Promote Settings into the top quick-action strip alongside Edit profile and Personal setup when available.
  const quickSettings = withAccounts && current ? accountApps.find((app) => app.id === "settings") : undefined;
  const excludedIds = quickSettings ? new Set<string>([quickSettings.id]) : undefined;
  const groups = groupAccountApps(accountApps, excludedIds);

  return (
    <div className="account-panel">
      <div className="account-person">
        <Avatar user={previewUser} name={profile?.name?.trim() || name} size={52}/>
        <div className="account-person-meta">
          <strong>{profile?.name?.trim() || name}</strong>
          <span>{user.email ?? t(filesPlace().name)}</span>
          {withAccounts && (
            <div className="account-person-head">
              {current && <span className="account-organization"><Building size={14}/>{current.name}</span>}
              <span className="account-pill">{roleLabel ?? t("workspace.account.signedIn")}</span>
            </div>
          )}
          {withAccounts && detailLine && (
            <div className="account-person-details" title={detailLine}>{detailLine}</div>
          )}
        </div>
        <button type="button" className="account-close" aria-label={t("workspace.close")} title={t("workspace.close")}><X size={20}/></button>
      </div>

      {withAccounts && current && !editing && (
        <div className="account-quick" role="group" aria-label={t("workspace.account.quickActions")}>
          <button
            type="button"
            className="account-quick-tile"
            onClick={(event) => {
              event.stopPropagation();
              setEditing(true);
            }}
          >
            <Pencil size={20}/>
            <span>{t("workspace.profile.edit")}</span>
          </button>
          <a className="account-quick-tile" href="#/onboarding">
            <Sparkles size={20}/>
            <span>{t("workspace.onboarding.menuEntry")}</span>
          </a>
          {quickSettings && (
            <a className="account-quick-tile" href={appPath(quickSettings)}>
              <AccountAppIcon app={quickSettings} size={20}/>
              <span><AppDisplayName app={quickSettings}/></span>
            </a>
          )}
        </div>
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
        {current && <span className="account-row current" aria-current="true"><Check size={20}/><span className="account-row-label">{current.name}</span></span>}
        {others.map((workspace) => <button key={workspace.id} type="button" className="account-row" onClick={() => attempt(switchWorkspace(workspace.id))}>
          <Building size={20}/><span className="account-row-label">{workspace.name}</span>
        </button>)}
      </div>}

      {invitations.map((invitation) => <div key={invitation.id} className="account-invitation" role="group" aria-label={t("workspace.invitationTo", { name: invitation.workspaceName })}>
        <MailPlus size={22}/>
        <p>{t("workspace.invitedBy", { name: invitation.invitedByName, organization: invitation.workspaceName })}</p>
        <div>
          <button type="button" className="account-text" onClick={() => attempt(answerInvitation(invitation, false))}>{t("workspace.decline")}</button>
          <button type="button" className="account-text primary" onClick={() => attempt(answerInvitation(invitation, true))}>{t("workspace.join")}</button>
        </div>
      </div>)}

      {failure && <p className="account-note" role="alert">{failure}</p>}

      {groups.map((group) => (
        <div key={group.id} className="account-section">
          <h3 className="account-section-label">{t(`workspace.account.section.${group.id}`)}</h3>
          <div className="account-card" role="group" aria-label={t(`workspace.account.section.${group.id}`)}>
            {group.apps.map((app) => (
              <a className="account-row" key={app.id} href={appPath(app)}>
                <AccountAppIcon app={app} size={20}/>
                <span className="account-row-label"><AppDisplayName app={app}/></span>
                <ChevronRight size={16} className="account-chevron ow-mirror"/>
              </a>
            ))}
          </div>
        </div>
      ))}

      <div className="account-section">
        <h3 className="account-section-label">{t("workspace.account.section.help")}</h3>
        <div className="account-card" role="group" aria-label={t("workspace.account.section.help")}>
          <a className="account-row" href="#/help" data-testid="account-menu-help-centre">
            <CircleHelp size={20}/>
            <span className="account-row-label">{t("workspace.help.title")}</span>
            <ChevronRight size={16} className="account-chevron ow-mirror"/>
          </a>
          <a className="account-row" href="#/help?tab=guides" data-testid="account-menu-getting-started">
            <Compass size={20}/>
            <span className="account-row-label">{t("workspace.help.gettingStartedMenu")}</span>
            <ChevronRight size={16} className="account-chevron ow-mirror"/>
          </a>
          <button
            type="button"
            className="account-row"
            data-testid="account-menu-send-feedback"
            onClick={() => openFeedbackDialog()}
          >
            <MessageSquarePlus size={20}/>
            <span className="account-row-label">{t("workspace.productFeedback.menuEntry")}</span>
            <ChevronRight size={16} className="account-chevron ow-mirror"/>
          </button>
        </div>
      </div>

      {!withAccounts && <p className="account-note">{t("workspace.thisWorkspaceHasNoAccountsEveryone")}</p>}

      {(withAccounts || switcher) && (
        <div className="account-footer">
          {switcher || <span/>}
          {withAccounts && (
            <button type="button" className="account-footer-action destructive" onClick={() => void signOut()}>
              <LogOut size={18}/>{t("workspace.signOut")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
