import { useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";
import {
  accountCapabilities,
  PROFILE_BIO_MAX,
  type ProfileView,
  type UpdateProfileInput,
} from "@open-workspace/core/accounts";
import type { User } from "@open-workspace/core/api";
import { personalOnboardingCapabilities, type PersonalOnboardingView } from "@open-workspace/core/setup";
import { answerInvitation, refreshSession, signOut, switchWorkspace, useSession } from "./account";
import { groupAccountApps, useAccountApps } from "./account-apps";
import { Avatar } from "./AccountMenu";
import { AppearanceSection } from "./AppearanceControl";
import type { AppManifest } from "./apps";
import { fetchSelfProfile, type ProfileState } from "./avatar";
import { ProfileAvatarControls } from "./ProfileAvatarControls";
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
  ListChecks,
  Lock,
  LogOut,
  MailPlus,
  MessageSquarePlus,
  Monitor,
  Pencil,
  Smartphone,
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
    return <span className="account-app-mark" style={{ width: size, height: size }} aria-hidden><app.Mark size={size} menu/></span>;
  }
  return <ProductIcon kind={app.id} size={size}/>;
}

function FirstTimeSetup({ guest }: { guest: boolean }) {
  const t = useT();
  const [progress, setProgress] = useState<PersonalOnboardingView | null>();
  useEffect(() => {
    let active = true;
    void callCapability<PersonalOnboardingView>(personalOnboardingCapabilities.get.id, {}).then(
      view => { if (active) setProgress(view); },
      () => { if (active) setProgress(null); },
    );
    return () => { active = false; };
  }, []);

  const remaining = progress?.remainingSteps.filter(step => !guest || step === "profile").length;
  if (progress === undefined || progress?.state === "completed" || remaining === 0) return null;
  const label = t("workspace.onboarding.menuEntry");
  const countLabel = remaining === undefined ? undefined : t("workspace.onboarding.remaining", { count: remaining });
  return <a className="account-quick-tile" href="#/onboarding" aria-label={label} aria-description={countLabel} title={countLabel}>
    <ListChecks size={20}/>
    <span>{label}</span>
    {remaining !== undefined && <b className="account-setup-count" aria-hidden>{remaining}</b>}
  </a>;
}

/**
 * What the account menu shows once it is opened (AccountMenu.tsx): a compact identity card, a top quick-action strip
 * (unfinished first-time setup, Edit profile, Settings), inline self-service profile editing, grouped preference and AI/agent cards
 * with trailing chevrons, organization switching and invitations, and a clean footer action bar for signing out.
 * It loads with the first opening, so that the script every visit starts with stays small.
 */
export default function AccountPanel({ children }: { children?: ReactNode }) {
  const t = useT();
  const who = useSession();
  const accountApps = useAccountApps();
  const nameFieldId = useId();
  const bioFieldId = useId();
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

  // On a phone, the desktop arrangement can be asked for, as Google's pages offer "Desktop version", and given up again.
  const form = useFormFactor();
  const fixed = formFactorChoice() !== "auto";
  const switcher = form === "mobile"
    ? <button type="button" className="account-footer-action" onClick={() => setFormFactor("desktop")}><Monitor size={18}/>{t("workspace.desktopVersion")}</button>
    : fixed && <button type="button" className="account-footer-action" onClick={() => setFormFactor("auto")}><Smartphone size={18}/>{t("workspace.mobileVersion")}</button>;

  // Promote Settings into the quick actions when the current account can open it.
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

      {children}
      {withAccounts && current && !editing && (
        <div className="account-quick" role="group" aria-label={t("workspace.account.quickActions")}>
          <FirstTimeSetup key={JSON.stringify([current.id, user.id])} guest={current.role === "guest"}/>
          <button
            type="button"
            className="account-quick-tile"
            onClick={(event) => {
              event.stopPropagation();
              setLoadingProfile(true);
              setEditing(true);
            }}
          >
            <Pencil size={20}/>
            <span>{t("workspace.profile.edit")}</span>
          </button>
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
              <div className="profile-avatar-row">
                <Avatar user={previewUser} name={draftName || name} size={56}/>
                {canEditAvatar ? (
                  <ProfileAvatarControls picture={previewUser.picture} disabled={savingProfile} onBusyChange={setSavingAvatar}
                    onChanged={avatar => setProfile(prev => prev && ({ ...prev, picture: avatar.picture, avatarCustomized: avatar.avatarCustomized }))}/>
                ) : <span style={lockBadgeStyle}><Lock size={14}/>{t("workspace.profile.managedByOrg")}</span>}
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
                  disabled={savingProfile || savingAvatar || !canSaveProfile}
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

      <AppearanceSection/>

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
