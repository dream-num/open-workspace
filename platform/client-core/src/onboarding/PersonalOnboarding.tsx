import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  accountCapabilities,
  PROFILE_BIO_MAX,
  type AvatarView,
  type ProfileView,
  type UpdateProfileInput,
} from "@open-workspace/core/accounts";
import type { Session, User } from "@open-workspace/core/api";
import type { DirectoryAdminSettings } from "@open-workspace/core/directory-admin";
import { memberWelcome, type MemberWelcomeView, type WorkspaceSummary } from "@open-workspace/core/organization";
import {
  personalOnboardingCapabilities,
  personalOnboardingSteps as ORDERED_STEPS,
  type PersonalOnboardingStep,
  type PersonalOnboardingView,
} from "@open-workspace/core/setup";
import { refreshSession } from "../account";
import { Avatar } from "../AccountMenu";
import { apps, homeApp, personalOnboardingSteps as contributedOnboardingSteps, turnedOff } from "../apps";
import { AuroraStage, BlurTitle, LazyHairlineStage, SpotlightSurface } from "../atmosphere";
import { AVATAR_ACCEPT, cropAndEncodeAvatar, fetchSelfProfile, type ProfileState } from "../avatar";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { forgetCards } from "../people/directory";
import { errorText, ProductIcon } from "../shell";
import { stillness } from "../setup/Typed";
import { Building, ImagePlus, Info, Lock, Trash2 } from "../ui/icons";
import "../setup/setup.css";
import "./onboarding.css";

export interface PersonalOnboardingProps {
  /** Identifies `(workspace, user)` so state resets cleanly on organization or account switch. */
  scope: string;
  /** Active workspace summary (`id`, `name`, `role`). */
  workspace: WorkspaceSummary;
  /** Active signed-in session snapshot. */
  who: Session;
  /** `"welcome"` is used by `MemberWelcome` (`#/welcome/:id`); `"onboarding"` is used at `#/onboarding`. */
  mode?: "onboarding" | "welcome";
  /** Optional exit handler (used by `MemberWelcome` to resolve invitation arrival before leaving). */
  onExit?: () => void | Promise<void>;
  /** Disables exit controls while an external exit navigation is in progress. */
  exiting?: boolean;
}

function requestedStep(): PersonalOnboardingStep | undefined {
  if (typeof window === "undefined") return undefined;
  const query = window.location.hash.split("?")[1] ?? "";
  const raw = new URLSearchParams(query).get("step");
  return raw && (ORDERED_STEPS as readonly string[]).includes(raw)
    ? raw as PersonalOnboardingStep
    : undefined;
}

/**
 * Track B Personal Onboarding 3-Step Wizard (`#/onboarding` and `#/welcome/:id`):
 * - P1 (`profile`): live circular avatar crop/upload, display name (respecting org lock policy), optional job title, org welcome note.
 * - P2 (`agent`): lazy-loaded Copilot agent customization step, or a BP70 model-free explanation card when no model is configured.
 * - P3 (`skills`): department-filtered org welcome skills + lazy-loaded Copilot work/skills step, or a crisp completion card.
 * Guests take a single-step fast-track on P1 and proceed directly into the workspace or invited resource.
 */
export default function PersonalOnboarding({
  scope,
  workspace,
  who,
  mode = "onboarding",
  onExit,
  exiting = false,
}: PersonalOnboardingProps) {
  const t = useT();
  const nameFieldId = useId();
  const bioFieldId = useId();
  const titleFieldId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const user: User = who.principal!.user;
  const isGuest = workspace.role === "guest";
  const isAdmin = Boolean(
    who.principal?.scopes.includes("admin")
    || workspace.role === "owner"
    || workspace.role === "admin",
  );
  const modelReady = Boolean(who.modelsConfigured);

  const visibleSteps = useMemo<readonly PersonalOnboardingStep[]>(
    () => (isGuest ? ["profile"] : ORDERED_STEPS),
    [isGuest],
  );

  const { AgentStep, SkillsStep } = useMemo(
    () => contributedOnboardingSteps(who.servicesOff),
    [who.servicesOff],
  );

  const initialQueryStep = useMemo(() => {
    if (mode === "welcome") return undefined;
    const asked = requestedStep();
    return asked && visibleSteps.includes(asked) ? asked : undefined;
  }, [mode, visibleSteps]);

  const [activeStep, setActiveStep] = useState<PersonalOnboardingStep>(() => initialQueryStep ?? "profile");
  const [turn, setTurn] = useState(0);
  const userPickedStep = useRef(Boolean(initialQueryStep));

  const [profile, setProfile] = useState<ProfileState | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [draftName, setDraftName] = useState(user.name);
  const nameTouched = useRef(false);
  const [draftBio, setDraftBio] = useState("");
  const bioTouched = useRef(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [canEditTitle, setCanEditTitle] = useState(false);

  const [onboarding, setOnboarding] = useState<PersonalOnboardingView | null>(null);
  const [intro, setIntro] = useState<MemberWelcomeView | null>(null);

  const [savingAvatar, setSavingAvatar] = useState(false);
  const [busy, setBusy] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileSaved, setProfileSaved] = useState(false);

  useEffect(() => {
    if (mode === "onboarding") {
      document.title = `${t("workspace.onboarding.title")} - Open Workspace`;
    }
  }, [mode, t]);

  useEffect(() => {
    let live = true;
    setLoadingProfile(true);
    setIntro(null);
    setOnboarding(null);
    setCanEditTitle(false);

    const loadDirectoryPolicy = isGuest
      ? Promise.resolve<DirectoryAdminSettings | null>(null)
      : callCapability<DirectoryAdminSettings>("organization.directory.settings.get", {}).catch(() => null);

    void Promise.all([
      fetchSelfProfile(user),
      callCapability<PersonalOnboardingView>(personalOnboardingCapabilities.get.id, {}).catch(() => null),
      callCapability<MemberWelcomeView>(memberWelcome.id).catch(() => null),
      loadDirectoryPolicy,
    ]).then(([loadedProfile, loadedOnboarding, loadedIntro, dirSettings]) => {
      if (!live) return;
      setProfile(loadedProfile);
      if (!nameTouched.current) setDraftName(loadedProfile.name);
      if (!bioTouched.current) setDraftBio(loadedProfile.bio ?? "");
      setLoadingProfile(false);

      if (loadedOnboarding) {
        setOnboarding(loadedOnboarding);
        if (mode === "onboarding" && !userPickedStep.current) {
          const nextRemaining = loadedOnboarding.remainingSteps.find((step) => visibleSteps.includes(step));
          if (nextRemaining) setActiveStep(nextRemaining);
        }
      }

      if (loadedIntro && loadedIntro.workspace === workspace.id) {
        setIntro(loadedIntro);
      }

      if (!isGuest && (isAdmin || Boolean(dirSettings?.editableFields.includes("title")))) {
        setCanEditTitle(true);
      }
    });

    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, workspace.id, isGuest, isAdmin, mode]);

  const canEditName = profile?.canEditName ?? true;
  const canEditAvatar = profile?.canEditAvatar ?? true;
  const effectiveEmail = profile?.email ?? user.email;
  const liveDisplayName = profile?.name ?? user.name;
  const previewUser: User = {
    ...user,
    name: draftName.trim() || liveDisplayName,
    picture: profile ? profile.picture : user.picture,
  };

  const selectStep = useCallback((step: PersonalOnboardingStep) => {
    userPickedStep.current = true;
    setActiveStep(step);
    setTurn((value) => value + 1);
    if (!stillness()) window.scrollTo({ top: 0 });
  }, []);

  const exitWorkspace = useCallback(async () => {
    if (onExit) {
      await onExit();
      return;
    }
    window.location.assign(`${window.location.pathname}#/`);
  }, [onExit]);

  const markStepComplete = useCallback(async (step: PersonalOnboardingStep) => {
    const updated = await callCapability<PersonalOnboardingView>(
      personalOnboardingCapabilities.completeStep.id,
      { step },
    ).catch(() => null);
    if (updated) setOnboarding(updated);
  }, []);

  const finishOnboarding = useCallback(async () => {
    const updated = await callCapability<PersonalOnboardingView>(
      personalOnboardingCapabilities.finish.id,
      {},
    ).catch(() => null);
    if (updated) setOnboarding(updated);
  }, []);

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

  async function persistProfileEdits(): Promise<boolean> {
    setProfileError("");
    const savedName = profile?.name ?? user.name;
    const savedBio = profile?.bio ?? "";
    const trimmedName = draftName.trim();
    const trimmedBio = draftBio.trim();
    const nameChanged = canEditName && trimmedName !== savedName;
    const bioChanged = trimmedBio !== savedBio;
    if (nameChanged && !trimmedName) {
      setProfileError("workspace.account.enterName");
      return false;
    }
    if (nameChanged || bioChanged) {
      const payload: UpdateProfileInput = {
        ...(nameChanged ? { name: trimmedName } : {}),
        ...(bioChanged ? { bio: trimmedBio } : {}),
      };
      const updated = await callCapability<ProfileView>(accountCapabilities.updateProfile.id, payload);
      setProfile((prev) => ({
        id: updated.id,
        name: updated.name,
        email: updated.email ?? prev?.email,
        picture: updated.picture ?? prev?.picture,
        bio: updated.bio,
        nameCustomized: updated.nameCustomized,
        avatarCustomized: updated.avatarCustomized,
        canEditName: prev?.canEditName ?? true,
        canEditAvatar: prev?.canEditAvatar ?? true,
      }));
      setDraftName(updated.name);
      setDraftBio(updated.bio ?? "");
      forgetCards();
      await refreshSession();
    }
    if (canEditTitle && draftTitle.trim()) {
      await callCapability("organization.directory.profile.update", { title: draftTitle.trim() }).catch(() => undefined);
    }
    return true;
  }

  async function handleContinueFromProfile() {
    setBusy(true);
    setProfileError("");
    try {
      const ok = await persistProfileEdits();
      if (!ok) return;
      await markStepComplete("profile");
      if (isGuest) {
        await finishOnboarding();
        await exitWorkspace();
        return;
      }
      selectStep("agent");
    } catch (error) {
      setProfileError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function handleSkipForNow() {
    setBusy(true);
    try {
      await callCapability<PersonalOnboardingView>(personalOnboardingCapabilities.defer.id, {}).catch(() => null);
      await exitWorkspace();
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickEnterWorkspace() {
    const savedName = profile?.name ?? user.name;
    const savedBio = profile?.bio ?? "";
    const hasPendingEdits = (canEditName && draftName.trim() !== savedName)
      || (draftBio.trim() !== savedBio)
      || (canEditTitle && Boolean(draftTitle.trim()));
    if (!hasPendingEdits) {
      await exitWorkspace();
      return;
    }
    setBusy(true);
    setProfileError("");
    try {
      const ok = await persistProfileEdits();
      if (!ok) return;
      await exitWorkspace();
    } catch (error) {
      setProfileError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function handleCompleteAgent() {
    await markStepComplete("agent");
    selectStep("skills");
  }

  function handleLaterAgent() {
    selectStep("skills");
  }

  async function handleFinishFromSkills() {
    setBusy(true);
    try {
      await markStepComplete("skills");
      await finishOnboarding();
      await exitWorkspace();
    } finally {
      setBusy(false);
    }
  }

  async function handleFinishNoModel() {
    setBusy(true);
    try {
      await finishOnboarding();
      await exitWorkspace();
    } finally {
      setBusy(false);
    }
  }

  const completedSet = new Set<PersonalOnboardingStep>(onboarding?.completedSteps ?? []);
  const doneCount = visibleSteps.filter((step) => completedSet.has(step)).length;
  const progress = visibleSteps.length > 0 ? doneCount / visibleSteps.length : 0;

  const orgSkillsSection = intro && intro.skills.length > 0 ? (
    <section className="ob-skills-card" aria-label={t("workspace.account.organizationSkills")}>
      <h2>{t("workspace.account.organizationSkills")}</h2>
      {mode === "onboarding" && (
        <p className="setup-note">{t("workspace.onboarding.organizationSkillsHint", { organization: workspace.name })}</p>
      )}
      <ul className="ob-skills-list">
        {intro.skills.map((skill) => (
          <li key={skill.id}>
            <strong>{skill.name}</strong> · {skill.description}
          </li>
        ))}
      </ul>
    </section>
  ) : null;

  const welcomeIntros = mode === "welcome"
    ? apps().map((app) => {
      const Intro = app.memberWelcome;
      return Intro && !turnedOff(app, who.servicesOff)
        ? <Suspense key={app.id} fallback={null}><Intro/></Suspense>
        : null;
    })
    : null;

  let body;
  if (activeStep === "profile") {
    const titleText = mode === "welcome"
      ? t("workspace.account.memberWelcome", { name: liveDisplayName })
      : t("workspace.onboarding.profileTitle");
    const leadText = mode === "welcome"
      ? t("workspace.account.joinedOrganization", { organization: workspace.name })
      : t("workspace.onboarding.profileLead", { organization: workspace.name });

    body = (
      <section className="setup-step">
        <div className="ob-header-meta">
          <span className="ob-badge"><Building size={14} aria-hidden="true"/>{workspace.name}</span>
          {isGuest && <span className="ob-badge">{t("workspace.onboarding.guestBadge")}</span>}
        </div>
        <BlurTitle as="h1" text={titleText}/>
        <p className="setup-lead">{leadText}</p>

        {intro?.line && <p className="ob-welcome-line">{intro.line}</p>}
        {isGuest && (
          <p className="ob-guest-banner">{t("workspace.onboarding.guestHint", { organization: workspace.name })}</p>
        )}

        {loadingProfile && !profile ? (
          <p className="setup-note" role="status">{t("workspace.profile.loading")}</p>
        ) : (
          <div className="ob-profile-grid">
            <div className="ob-avatar-panel">
              <div className="ob-avatar-preview">
                <Avatar user={previewUser} name={draftName || liveDisplayName} size={88}/>
              </div>
              <div className="ob-avatar-actions">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={AVATAR_ACCEPT}
                  aria-label={t("workspace.profile.uploadPhoto")}
                  hidden
                  onChange={(event) => void handleFileSelected(event)}
                />
                <div>
                  {canEditAvatar ? (
                    <>
                      <button
                        type="button"
                        className="ob-button"
                        disabled={savingAvatar || busy || exiting}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <ImagePlus size={16} aria-hidden="true"/>
                        {savingAvatar ? t("workspace.profile.saving") : t("workspace.profile.uploadPhoto")}
                      </button>
                      {previewUser.picture && (
                        <button
                          type="button"
                          className="ob-button ob-button-danger"
                          disabled={savingAvatar || busy || exiting}
                          onClick={() => void handleRemoveAvatar()}
                        >
                          <Trash2 size={16} aria-hidden="true"/>
                          {t("workspace.profile.removePhoto")}
                        </button>
                      )}
                    </>
                  ) : (
                    <span className="ob-lock-badge">
                      <Lock size={14} aria-hidden="true"/>{t("workspace.profile.managedByOrg")}
                    </span>
                  )}
                </div>
                {canEditAvatar && <p className="setup-note">{t("workspace.onboarding.photoHint")}</p>}
              </div>
            </div>

            <div className="ob-field">
              <label htmlFor={nameFieldId}>{t("workspace.profile.displayName")}</label>
              <input
                id={nameFieldId}
                type="text"
                maxLength={100}
                value={draftName}
                disabled={!canEditName || busy || exiting}
                onChange={(event) => {
                  nameTouched.current = true;
                  setDraftName(event.target.value);
                  setProfileSaved(false);
                }}
              />
              {!canEditName && (
                <span className="ob-lock-badge">
                  <Lock size={14} aria-hidden="true"/>{t("workspace.profile.managedByOrg")}
                </span>
              )}
            </div>

            <div className="ob-field">
              <label htmlFor={bioFieldId}>{t("workspace.profile.bio")}</label>
              <input
                id={bioFieldId}
                type="text"
                maxLength={PROFILE_BIO_MAX}
                value={draftBio}
                placeholder={t("workspace.profile.bioPlaceholder")}
                disabled={busy || exiting}
                onChange={(event) => {
                  bioTouched.current = true;
                  setDraftBio(event.target.value);
                  setProfileSaved(false);
                }}
              />
            </div>

            {effectiveEmail && mode === "onboarding" && (
              <div className="ob-email">
                <span>{t("workspace.onboarding.emailLabel")}</span>
                <strong>{effectiveEmail}</strong>
              </div>
            )}

            {canEditTitle && (
              <div className="ob-field">
                <label htmlFor={titleFieldId}>{t("workspace.onboarding.jobTitle")}</label>
                <input
                  id={titleFieldId}
                  type="text"
                  maxLength={200}
                  value={draftTitle}
                  placeholder={t("workspace.onboarding.jobTitlePlaceholder")}
                  disabled={busy || exiting}
                  onChange={(event) => setDraftTitle(event.target.value)}
                />
              </div>
            )}
          </div>
        )}

        {profileError && <p className="setup-error" role="alert">{t(profileError)}</p>}
        {profileSaved && !profileError && <p className="ob-status" role="status">{t("workspace.profile.saved")}</p>}

        {mode === "welcome" && orgSkillsSection}
        {mode === "welcome" && welcomeIntros}

        <div className="setup-actions">
          {mode === "welcome" ? (
            <>
              {!isGuest && (modelReady && Boolean(AgentStep || SkillsStep)) && (
                <button
                  type="button"
                  disabled={busy || savingAvatar || exiting}
                  onClick={() => void handleContinueFromProfile()}
                >
                  {t("workspace.onboarding.continue")}
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={busy || savingAvatar || exiting}
                onClick={() => void handleQuickEnterWorkspace()}
              >
                {t("workspace.account.enterWorkspace")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={busy || savingAvatar || exiting}
                onClick={() => void handleSkipForNow()}
              >
                {t("workspace.onboarding.skipForNow")}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || savingAvatar || exiting}
                onClick={() => void handleContinueFromProfile()}
              >
                {isGuest ? t("workspace.onboarding.saveAndEnter") : t("workspace.onboarding.continue")}
              </button>
            </>
          )}
        </div>
      </section>
    );
  } else if (activeStep === "agent") {
    body = modelReady && AgentStep ? (
      <Suspense fallback={<section className="setup-step"><p role="status">{t("workspace.setup.opening")}</p></section>}>
        <AgentStep
          modelReady={modelReady}
          showHeader
          onComplete={handleCompleteAgent}
          onLater={handleLaterAgent}
        />
      </Suspense>
    ) : (
      <section className="setup-step">
        <BlurTitle as="h1" text={t("workspace.onboarding.noModelTitle")}/>
        <div className="ob-no-model">
          <Info size={20} aria-hidden="true"/>
          <p>{t("workspace.onboarding.noModelLead", { organization: workspace.name })}</p>
        </div>
        <div className="setup-actions">
          <button type="button" disabled={busy || exiting} onClick={() => selectStep("skills")}>
            {t("workspace.setup.next")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || exiting}
            onClick={() => void handleFinishNoModel()}
          >
            {t("workspace.onboarding.noModelAction")}
          </button>
        </div>
      </section>
    );
  } else {
    body = modelReady && SkillsStep ? (
      <div className="ob-step-stack">
        {orgSkillsSection}
        <Suspense fallback={<section className="setup-step"><p role="status">{t("workspace.setup.opening")}</p></section>}>
          <SkillsStep
            showHeader
            onComplete={handleFinishFromSkills}
            onLater={handleFinishFromSkills}
            primaryLabel={t("workspace.account.enterWorkspace")}
          />
        </Suspense>
      </div>
    ) : (
      <section className="setup-step">
        <BlurTitle as="h1" text={t("workspace.onboarding.readyTitle")}/>
        <p className="setup-lead">{t("workspace.onboarding.readyLead", { organization: workspace.name })}</p>
        {orgSkillsSection}
        <div className="setup-actions">
          <button
            type="button"
            className="primary"
            disabled={busy || exiting}
            onClick={() => void handleFinishFromSkills()}
          >
            {t("workspace.account.enterWorkspace")}
          </button>
        </div>
      </section>
    );
  }

  const activeIndex = Math.max(0, visibleSteps.indexOf(activeStep));
  const stepCode = `${String(activeIndex + 1).padStart(2, "0")} / ${String(Math.max(1, visibleSteps.length)).padStart(2, "0")}`;

  return (
    <main className={`setup${modelReady ? " setup-alive" : ""}${mode === "welcome" ? " ob-welcome-shell" : ""}`}>
      <AuroraStage alive={modelReady} intensity={modelReady ? "vivid" : "subtle"}/>
      <div className="setup-frame">
        <nav className="setup-rail" aria-label={t("workspace.onboarding.stepsLabel")}>
          <div className="setup-rail-bar">
            <div className="setup-rail-top">
              <div className="setup-rail-head">
                <ProductIcon kind={homeApp().id} size={28}/>
                <p className="setup-product">{t("workspace.onboarding.title")}</p>
              </div>
              {visibleSteps.length > 1 && (
                <div className="setup-progress">
                  <small>{t("workspace.setup.progress", { done: doneCount, total: visibleSteps.length })}</small>
                  <div className="setup-progress-track" aria-hidden="true">
                    <span className="setup-progress-fill" style={{ transform: `scaleX(${progress})` }}/>
                  </div>
                </div>
              )}
            </div>
            <div className="setup-tracks">
              <div className="setup-track">
                <p className="setup-track-label">{t("workspace.onboarding.trackLabel")}</p>
                <ol>
                  {visibleSteps.map((step, index) => {
                    const done = completedSet.has(step);
                    return (
                      <li
                        key={step}
                        className={done ? "setup-done" : undefined}
                        aria-current={step === activeStep ? "step" : undefined}
                      >
                        <span className="setup-step-dot" aria-hidden="true">
                          {done
                            ? <svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M2.2 6.2 4.8 8.8 9.8 3.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
                            : index + 1}
                        </span>
                        <div className="setup-step-meta">
                          <button type="button" onClick={() => selectStep(step)}>
                            {t(`workspace.onboarding.step.${step}`)}
                          </button>
                          <small>{done ? t("workspace.setup.state.done") : t("workspace.setup.state.todo")}</small>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </div>
            </div>
          </div>
        </nav>

        <div className="setup-stage">
          <aside className="setup-hero" aria-label={t("workspace.brand.showcaseLabel")}>
            <p className="setup-hero-kicker">
              <span>{stepCode}</span>
              <span aria-hidden="true">·</span>
              <span>{t("workspace.onboarding.trackLabel")}</span>
            </p>
            <p className="setup-hero-lead">{t("workspace.brand.positioning")}</p>
            <div className="setup-rail-stage" aria-hidden="true">
              <LazyHairlineStage variant={activeStep} alive={modelReady}/>
            </div>
            <ul className="setup-hero-pillars">
              <li>{t("workspace.brand.pillar.record")}</li>
              <li>{t("workspace.brand.pillar.context")}</li>
              <li>{t("workspace.brand.pillar.sovereign")}</li>
            </ul>
          </aside>
          <div className="setup-content">
            <div className="setup-page" key={`${activeStep}:${turn}`}>
              <SpotlightSurface className="setup-spotlight">{body}</SpotlightSurface>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
