import { LoadingBar } from "../ui/LoadingBar";
import { useBrand } from "../brand";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session } from "@open-workspace/core/api";
import { platformSteps, setupCapabilities, setupRoutes, type SetupState, type SetupStepView, type SetupView } from "@open-workspace/core/setup";
import { adminPages, setupStepPages } from "../admin";
import { AuroraStage, BlurTitle, LazyHairlineStage, SpotlightSurface, type HairlineVariant } from "../atmosphere";
import { readCachedPack } from "../boot";
import { callCapability } from "../capabilities";
import { translateText, useT } from "../i18n";
import { currentPack, installedPackDescriptors } from "../interface";
import { WorkspaceMark } from "../shell";
import { Administrator } from "./Administrator";
import { stillness } from "./Typed";
import "./setup.css";

/*
 * The set-up pages (FR1; platform/client-core/DESIGN.md, "The set-up pages"). `#/setup/<link>` is what the terminal
 * printed: the link is taken out of the address at once and kept in memory until the administrator's step takes it.
 * `#/setup` goes on where the organization stands, and `#/setup?step=<id>` opens one step. The steps are the server's;
 * each is drawn by its module's page, registered beside its Admin page, or else by what it declares.
 */

const ADMINISTRATOR = platformSteps.administrator;
const SETUP_TOKEN_KEY = "ow:setup:pending-token";
const TOKEN_PATTERN = /^[\w-]{20,100}$/;

/** Reads the set-up token from `#/setup/<link>` purely during render; cleared after commit (SET-051). */
function readLink(route: string): string | undefined {
  const match = /^\/setup\/([\w-]{20,100})$/.exec(route);
  return match ? match[1] : undefined;
}
function readStoredToken(): string | undefined {
  try {
    const value = window.sessionStorage.getItem(SETUP_TOKEN_KEY) ?? undefined;
    return value && TOKEN_PATTERN.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
function writeStoredToken(value: string) {
  try { window.sessionStorage.setItem(SETUP_TOKEN_KEY, value); } catch { /* storage unavailable */ }
}
function clearStoredToken() {
  try { window.sessionStorage.removeItem(SETUP_TOKEN_KEY); } catch { /* storage unavailable */ }
}
const asked = (route: string) => new URLSearchParams(route.split("?")[1] ?? "").get("step") ?? undefined;
const titleOf = (step: Pick<SetupStepView, "id" | "title">) => translateText(`${step.id.split(".")[0]}.setup.${step.id.split(".")[1]}.title`, step.title);
const describe = (step: Pick<SetupStepView, "id" | "description">) => translateText(`${step.id.split(".")[0]}.setup.${step.id.split(".")[1]}.description`, step.description);

/** Maps the active set-up step to its architectural isometric HairlineStage scene. */
function stageVariant(stepId?: string): HairlineVariant {
  if (!stepId) return "starter";
  if (stepId === platformSteps.administrator || stepId.startsWith("identity.")) return "profile";
  if (stepId === platformSteps.interface) return "features";
  if (stepId === platformSteps.connection) return "models";
  if (stepId === platformSteps.speech || stepId.includes("speech") || stepId.includes("voice")) return "speech";
  if (stepId === platformSteps.agent || stepId.includes("agent")) return "agent";
  if (stepId === platformSteps.features || stepId.includes("feature")) return "features";
  if (stepId.includes("skill")) return "skills";
  return "starter";
}

const isPersonalStep = (step: SetupStepView) =>
  step.id === platformSteps.agent || step.id.startsWith("copilot.") || step.id.includes("personal") || step.id.includes("profile") || step.id.includes("skill");

export default function Setup({ route, who }: { route: string; who: Session | null }) {
  const t = useT();
  const product = useBrand()?.productName ?? t("workspace.brand.name");
  const [token, setToken] = useState<string | undefined>(() => {
    const fromRoute = readLink(route);
    if (fromRoute) {
      writeStoredToken(fromRoute);
      return fromRoute;
    }
    return readStoredToken();
  });
  useEffect(() => {
    const fromRoute = readLink(route);
    if (fromRoute) {
      writeStoredToken(fromRoute);
      setToken(fromRoute);
    }
    if (/^#\/setup\/([\w-]{20,100})$/.test(window.location.hash)) {
      history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/setup`);
    }
  }, [route]);
  // Clear sessionStorage as soon as setup/begin consumes or rejects the token, but keep the in-memory
  // `token` state until `done()` reloads into the signed-in session so `<Administrator>` never unmounts
  // mid-submit while creating the administrator and setting their password/passkey.
  const consumeToken = useCallback(() => {
    clearStoredToken();
  }, []);
  const [state, setState] = useState<SetupState | null>();
  const [view, setView] = useState<SetupView | null>();
  const [current, setCurrent] = useState<string | undefined>(() => asked(route));
  const [alive, setAlive] = useState(false);
  const [turn, setTurn] = useState(0);
  const latestTurn = useRef(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const Help = adminPages().find(page => page.setupHelp)?.Page;
  const pages = useMemo(() => setupStepPages(), []);
  const principal = who?.principal ?? undefined;

  const read = useCallback(async () => {
    const answer = await fetch(setupRoutes.state, { cache: "no-store" }).then((response) => response.ok ? response.json() as Promise<SetupState> : null, () => null);
    setState(answer);
    if (answer?.administrator) {
      clearStoredToken();
      setToken(undefined);
      if (principal) setView(await callCapability<SetupView>(setupCapabilities.get.id, {}).catch(() => null));
    }
    return answer;
  }, [principal]);
  useEffect(() => { void read(); }, [read]);

  const steps: SetupStepView[] = view?.steps ?? (state?.steps ?? []).map((step) => ({ ...step, capabilities: [], module: step.id.split(".")[0], state: "todo", waitingFor: [] }));
  const open = current && steps.some((step) => step.id === current) ? current
    : state && !state.administrator ? ADMINISTRATOR
    : steps.find((step) => step.state === "todo" && !step.waitingFor.length)?.id;
  const shown = steps.find((step) => step.id === open);

  const openStep = useCallback((id: string) => {
    setCurrent(id);
    setTurn(++latestTurn.current);
  }, []);

  /** Turns to the next step: the leaving one fades, the coming one follows (SET-027); at once with reduced motion. */
  const next = useCallback(async (after?: string) => {
    const fresh = await read();
    if (!fresh?.administrator) return;
    const listed = (await callCapability<SetupView>(setupCapabilities.get.id, {}).catch(() => null))?.steps ?? [];
    // This step can finish saving after the administrator has already opened another one.
    if (turn !== latestTurn.current) return;
    const from = listed.findIndex((step) => step.id === after);
    const coming = listed.slice(from + 1).find((step) => step.state === "todo" && !step.waitingFor.length);
    openStep(coming?.id ?? "");
    if (!stillness()) window.scrollTo({ top: 0 });
  }, [read, turn, openStep]);
  const finishAdministrator = useCallback(() => {
    // Signed in as the administrator now: the page starts over with the session, where the set-up goes on.
    window.location.replace(`${window.location.pathname}#/setup`);
    window.location.reload();
  }, []);
  const later = (step: SetupStepView) => async () => {
    await callCapability(setupCapabilities.defer.id, { step: step.id });
    await next(step.id);
  };

  if (state === undefined) return <main className="setup"><AuroraStage intensity="subtle"/><LoadingBar label={t("workspace.setup.opening")}/></main>;
  if (state === null) return <main className="setup" role="alert"><AuroraStage intensity="subtle"/>{t("workspace.setup.unavailable")}</main>;
  // Before the administrator exists, only whoever opened the link has a session: that is who goes on (SET-002).
  const holder = Boolean(principal && !state.administrator);
  const cachedPack = readCachedPack(installedPackDescriptors(), principal?.workspace?.id);
  const packChanged = Boolean(
    cachedPack && currentPack()?.id && cachedPack !== currentPack()?.id && !new URLSearchParams(window.location.search).get("pack"),
  );
  const openTarget = (hash: string) => {
    if (packChanged) {
      // Leave the hash empty for the workspace home so the newly selected pack's default landing route takes effect.
      window.history.replaceState(null, "", hash === "#/" ? window.location.pathname : `${window.location.pathname}${hash}`);
      window.location.reload();
      return;
    }
    window.location.assign(`${window.location.pathname}${hash}`);
  };
  const openWorkspace = () => openTarget("#/");
  // BP70: keep AI help and agent setup controls strictly hidden when no model is configured.
  const connectionDone = steps.some((step) => step.id === platformSteps.connection && step.state === "done");
  const modelReady = alive || (connectionDone && who?.modelsConfigured !== false);

  let body;
  if (!state.administrator && !token && !holder) {
    body = <section className="setup-step">
      <BlurTitle as="h1" text={t("workspace.setup.linkEnded")}/>
      <p className="setup-lead">{t("workspace.setup.linkEndedLead")}</p>
      <div className="setup-actions"><a className="primary" href="#/">{t("workspace.signIn")}</a></div>
    </section>;
  } else if (!state.administrator) {
    body = <Administrator token={token} begun={holder} done={finishAdministrator} onTokenUsed={consumeToken}
      known={{ ...(principal && principal.user.name !== "Set-up" ? { name: principal.user.name } : {}), ...(principal?.workspace?.name ? { organization: principal.workspace.name } : {}) }}/>;
  } else if (!principal) {
    body = <section className="setup-step">
      <BlurTitle as="h1" text={t("workspace.setup.signIn")}/>
      <div className="setup-actions"><a className="primary" href="#/">{t("workspace.signIn")}</a></div>
    </section>;
  } else if (view === null || (view && !principal.scopes.includes("admin") && principal.workspace?.role !== "owner" && principal.workspace?.role !== "admin")) {
    body = <section className="setup-step"><BlurTitle as="h1" text={t("workspace.setup.notAdministrator")}/>
      <div className="setup-actions"><button type="button" className="primary" onClick={openWorkspace}>{t("workspace.setup.open")}</button></div></section>;
  } else if (!view) {
    body = <LoadingBar label={t("workspace.setup.opening")}/>;
  } else if (!shown) {
    const waiting = view.steps.filter((step) => step.state === "later" || step.state === "todo").length;
    body = <section className="setup-step">
      <BlurTitle as="h1" text={t("workspace.setup.finishedTitle")}/>
      <p className="setup-lead">{waiting ? t("workspace.setup.leftLead", { count: waiting }) : t("workspace.setup.finishedLead")}</p>
      {adminPages().map(({ id, setupCompletion: Complete }) => Complete &&
        <Suspense key={JSON.stringify([id, principal.user.id, principal.workspace?.id])} fallback={<LoadingBar/>}><Complete servicesOff={who?.servicesOff}/></Suspense>)}
      <div className="setup-actions">
        <a href="#/onboarding" onClick={packChanged ? (event) => { event.preventDefault(); openTarget("#/onboarding"); } : undefined}>{t(modelReady ? "workspace.setup.personalize" : "workspace.setup.personalizeProfile")}</a>
        <button type="button" className="primary" autoFocus onClick={openWorkspace}>{t("workspace.setup.open")}</button>
      </div>
    </section>;
  } else {
    const Step = pages.get(shown.id);
    const deferrable = !shown.required;
    body = Step
      ? <Suspense fallback={<LoadingBar label={t("workspace.setup.opening")}/>}>
        <Step step={shown} done={() => void next(shown.id)} alive={() => setAlive(true)} {...(deferrable ? { later: () => void later(shown)() } : {})}/>
      </Suspense>
      : <section className="setup-step">
        <BlurTitle as="h1" text={titleOf(shown)}/>
        <p className="setup-lead">{describe(shown)}</p>
        <p>{t("workspace.setup.byCapabilities")}</p>
        <ul className="setup-capabilities">{shown.capabilities.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
        <div className="setup-actions">
          {deferrable && <button type="button" onClick={() => void later(shown)()}>{t("workspace.setup.later")}</button>}
          <button type="button" className="primary" onClick={() => void next(shown.id)}>{t("workspace.setup.next")}</button>
        </div>
      </section>;
  }

  const named = (step: SetupStepView) => step.id === ADMINISTRATOR ? t("workspace.setup.administrator.title") : titleOf(step);
  const label = (step: SetupStepView) => step.state === "done" ? t("workspace.setup.state.done") : step.state === "later" ? t("workspace.setup.state.later")
    : step.state === "dismissed" ? t("workspace.setup.state.dismissed") : step.waitingFor.length ? t("workspace.setup.state.waiting") : t("workspace.setup.state.todo");
  const stepClass = (step: SetupStepView) => step.state === "done" ? "setup-done"
    : step.state === "later" ? "setup-step-later"
    : step.waitingFor.length ? "setup-step-waiting"
    : undefined;

  const canAsk = Boolean(Help && view && modelReady);
  const showingHelp = canAsk && helpOpen;

  const workspaceSteps = steps.filter((step) => !isPersonalStep(step));
  const personalSteps = steps.filter(isPersonalStep);
  const tracks = [
    ...(workspaceSteps.length ? [{ id: "workspace", label: "workspace.setup.track.workspace", steps: workspaceSteps }] : []),
    ...(personalSteps.length ? [{ id: "personal", label: "workspace.setup.track.personal", steps: personalSteps }] : []),
  ];
  const totalSteps = steps.length;
  const doneSteps = steps.filter((step) => step.state === "done" || step.state === "dismissed").length;
  const progress = totalSteps > 0 ? doneSteps / totalSteps : 0;
  const openIndex = Math.max(0, steps.findIndex((step) => step.id === open));
  const stepCode = `${String(openIndex + 1).padStart(2, "0")} / ${String(Math.max(1, totalSteps)).padStart(2, "0")}`;
  const activeTrackLabel = shown && isPersonalStep(shown) ? "workspace.setup.track.personal" : "workspace.setup.track.workspace";

  return <main className={`setup${alive ? " setup-alive" : ""}`}>
    <AuroraStage alive={alive} intensity={alive ? "vivid" : "subtle"}/>
    <div className="setup-frame">
      <nav className="setup-rail" aria-label={t("workspace.setup.steps")}>
        <div className="setup-rail-bar">
          <div className="setup-rail-head">
            <WorkspaceMark size={28}/>
            <p className="setup-product">{t("workspace.setup.title", { product })}</p>
          </div>
          <div className="setup-tracks">
            {tracks.map((track) => (
              <div className="setup-track" key={track.id}>
                {tracks.length > 1 && <p className="setup-track-label">{t(track.label)}</p>}
                <ol>
                  {track.steps.map((step) => {
                    const index = steps.findIndex((entry) => entry.id === step.id) + 1;
                    const title = named(step);
                    const clickable = Boolean(view && step.state !== "dismissed" && step.id !== ADMINISTRATOR);
                    const content = <>
                      <span className="setup-step-dot" aria-hidden="true">
                        {step.state === "done"
                          ? <svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M2.2 6.2 4.8 8.8 9.8 3.4" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"/></svg>
                          : index}
                      </span>
                      <span className="setup-step-meta">{title}</span>
                    </>;
                    const status = label(step);
                    return <li key={step.id} className={stepClass(step)} aria-current={step.id === open ? "step" : undefined} aria-description={status} data-tip={`${index}. ${title} · ${status}`}>
                      {clickable
                        ? <button type="button" onClick={() => { setHelpOpen(false); openStep(step.id); }}>{content}</button>
                        : <span>{content}</span>}
                    </li>;
                  })}
                </ol>
              </div>
            ))}
          </div>
          {totalSteps > 0 && <div className="setup-progress">
            <small>{t("workspace.setup.progress", { done: doneSteps, total: totalSteps })}</small>
            <div className="setup-progress-track" aria-hidden="true">
              <span className="setup-progress-fill" style={{ transform: `scaleX(${progress})` }}/>
            </div>
          </div>}
        </div>
      </nav>
      <div className="setup-stage">
        <aside className="setup-hero" aria-label={t("workspace.brand.showcaseLabel", { product })}>
          <p className="setup-hero-kicker">
            <span>{stepCode}</span>
            <span aria-hidden="true">·</span>
            <span>{t(activeTrackLabel)}</span>
          </p>
          <p className="setup-hero-lead">{t("workspace.brand.positioning")}</p>
          <div className="setup-rail-stage" aria-hidden="true">
            <LazyHairlineStage variant={stageVariant(open)} alive={alive}/>
          </div>
          <ul className="setup-hero-pillars">
            <li>{t("workspace.brand.pillar.record")}</li>
            <li>{t("workspace.brand.pillar.context")}</li>
            <li>{t("workspace.brand.pillar.sovereign")}</li>
          </ul>
        </aside>
        <div className="setup-content">
          {!window.isSecureContext && <p className="setup-note" role="note">
            {t("workspace.setup.insecureMedia")}{" "}
            <a href="#/admin/p/console.https">{t("workspace.setup.insecureMediaLink")}</a>
          </p>}
          {canAsk && <div className="setup-tabs" role="tablist" aria-label={t("workspace.setup.title", { product })}>
            {(["steps", "help"] as const).map(tab => {
              const selected = (tab === "help") === showingHelp;
              return <button type="button" role="tab" key={tab} id={`setup-tab-${tab}`} aria-controls={`setup-panel-${tab}`}
                tabIndex={selected ? 0 : -1} aria-selected={selected} onClick={() => setHelpOpen(tab === "help")}
                onKeyDown={event => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const help = event.key === "End" || (event.key !== "Home" && tab === "steps");
                  setHelpOpen(help);
                  document.getElementById(`setup-tab-${help ? "help" : "steps"}`)?.focus();
                }}>{t(tab === "steps" ? "workspace.setup.tabSteps" : "workspace.setup.tabHelp")}</button>;
            })}
          </div>}
          <div id="setup-panel-steps" role={canAsk ? "tabpanel" : undefined} aria-labelledby={canAsk ? "setup-tab-steps" : undefined} hidden={showingHelp}>
            <div className="setup-page" key={`${open ?? "end"}:${turn}`}>
              <SpotlightSurface className="setup-spotlight">{body}</SpotlightSurface>
            </div>
          </div>
          {canAsk && Help && <div id="setup-panel-help" role="tabpanel" aria-labelledby="setup-tab-help" hidden={!showingHelp}>
            {showingHelp && <Suspense fallback={<LoadingBar label={t("workspace.setup.opening")}/>}><Help route=""/></Suspense>}
          </div>}
        </div>
      </div>
    </div>
  </main>;
}
