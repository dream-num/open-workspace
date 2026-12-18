import { Component, Fragment, lazy, Suspense, useDeferredValue, useEffect, useRef, useState, type ReactNode } from "react";
import { fileIdInRoute, readReturn } from "@open-workspace/core/navigation";
import { isSuiteEnabled, linkRoute, sessionScope, useSession } from "./account";
import { apps, appById, appIdentityName, appName, appOfKind, brandSource, homeApp, kindById, landingAddress, pageFor, publicPageFor, turnedOff, unavailableFileOf, viewFor, type AppManifest } from "./apps";
import { applyBrand, followBrand, useBrand } from "./brand";
import { catalogRefresh } from "./catalog";
import { useFormFactor } from "./formFactor";
import { useT } from "./i18n";
import { useLiveEvents } from "./live";
import { refreshLocalization, useLocalizationPreferences } from "./localization";
import { ancestry, isContainer, isTrashed, type WorkspaceFile } from "./model";
import { errorText, filePath, AppsLauncherButton, HeaderStatusWidgets, HelpTrigger } from "./shell";
import { INTERFACE_CHANGED_EVENT } from "@open-workspace/core/interface";
import { AccountMenu } from "./AccountMenu";
import { persistOrgPack, reconcileSessionInterface } from "./boot";
import { applyPalette, currentPack, packDescriptor } from "./interface";
import { workspaceAttentionHost } from "./attention";
import { AttentionHost } from "./AttentionHost";
import { EmergencyStopBanner } from "./EmergencyStopBanner";
import { FeedbackHost } from "./feedback/FeedbackHost";
import { PanelButtons, PanelHost } from "./panels";
import { KeptHost } from "./kept";
import { TooltipHost } from "./TooltipHost";
import { appShellFrame } from "./frames/own";
import { useShellContribution, useShellMeta } from "./frames/shell-store";
import { provideSurface } from "./surface";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { FILE_RESOURCE, GENERAL_CONTEXT } from "@open-workspace/core/surface";
import { listFiles, subscribe } from "./storage";
import { loadSkinPart } from "./interface";
import { catalogPublished } from "@open-workspace/core/language-packs";

// The editor shell loads with the first file that needs it (with the pack's editor skin), and the sign-in page only where people sign in.
const EditorShell = lazy(() => Promise.all([import("./editor/Editor"), loadSkinPart("editor")]).then(([module]) => module));
const LazyThemeButton = lazy(() => import("./AppearanceControl").then((module) => ({ default: module.ThemePopoverButton })));
const SignIn = lazy(() => import("./SignIn"));
const SignInOwed = lazy(() => import("./SignInOwed"));
const NoOrganization = lazy(() => import("./NoOrganization"));
const Consent = lazy(() => import("./Consent"));
const EndSession = lazy(() => import("./EndSession"));
// The pages a link opens (K7): making an account from an invitation, getting back in with a recovery link.
const FirstDayLink = lazy(() => import("./FirstDayLink"));
const Join = lazy(() => import("./Join"));
const MemberWelcome = lazy(() => import("./MemberWelcome"));
const Recover = lazy(() => import("./Join").then((module) => ({ default: module.Recover })));
// The first set-up's pages (FR1), opened from the terminal's link and from Admin's list: a chunk of their own.
const Setup = lazy(() => import("./setup/Setup"));
// Track B Personal Onboarding 3-step wizard (`#/onboarding`), lazy-loaded to keep the initial bundle small.
const PersonalOnboarding = lazy(() => import("./onboarding/PersonalOnboarding"));
// Localized In-Product Help Centre & first-run guides (`#/help`, BP82; RD.4), lazy-loaded on demand.
const HelpCentre = lazy(() => import("./help/HelpCentre"));
// Shared left-navigation shell for personal configuration pages (`AppManifest.account`), lazy-loaded on demand.
const AccountShell = lazy(() => import("./AccountShell"));
const getRoute = () => window.location.hash.slice(1) || "/";
/** The changes to files others make, which the lists and the open file follow. */
const FILE_EVENTS = ["files.file.*"];

/**
 * The frame every app runs in: it keeps the file catalog in step with storage and shows the page the address
 * names. `#/file/:id` opens a file with the app that makes its kind, `#/<app id>` and everything under it is
 * that app's page, and every other address belongs to the home app. A workspace with accounts shows none of
 * it to someone who has not signed in: they get the sign-in page, and come back to the address they asked for.
 */
export function Workspace() {
  const [route, setRoute] = useState(getRoute);
  const Guest = publicPageFor(route);
  const inPublicPage = Boolean(Guest);
  useEffect(() => {
    const change = () => {
      const next = getRoute();
      // Crossing this boundary discards the organization's localization and account caches.
      if (Boolean(publicPageFor(next)) !== inPublicPage) location.reload();
      else setRoute(next);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, [inPublicPage]);
  if (Guest) return <Suspense fallback={<main className="message" role="status"/>}><Guest key={route} route={route}/></Suspense>;
  // What must keep running across pages, a call, is held beside them, so that changing the page does not end it.
  return <><WorkspacePage route={route}/><KeptHost/><SessionOverlays/></>;
}

function SessionOverlays() {
  const session = useSession();
  if (!session?.principal?.workspace) return null;
  return <>{apps().map(app => {
    const Overlay = app.sessionOverlay;
    if (!Overlay || turnedOff(app, session.servicesOff)) return null;
    return <Suspense key={app.id + sessionScope(session)} fallback={null}><Overlay/></Suspense>;
  })}</>;
}

function WorkspaceHelpPlace() {
  const helpExtras = useShellContribution("helpExtras");
  return <HelpTrigger help={helpExtras}/>;
}

function WorkspaceAccountPlace() {
  const status = useShellContribution("accountStatus");
  const items = useShellContribution("accountItems");
  const organization = useShellContribution("accountOrganization");
  return <AccountMenu organization={organization ?? true} status={status}>{items}</AccountMenu>;
}

// A rejected lazy import stays rejected until reload. Keep the shell usable and let another route recover.
class PageBoundary extends Component<{ route: string; fallback: ReactNode; children: ReactNode }> {
  state = { route: this.props.route, failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  static getDerivedStateFromProps({ route }: { route: string }, state: { route: string }) {
    return route === state.route ? null : { route, failed: false };
  }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

/**
 * Persistent outer workspace shell mounted once above routes inside `WorkspacePage` so navigation between apps and
 * files never unmounts persistent chrome or `PanelHost` (Copilot). `<KeptHost/>` stays beside `WorkspacePage`.
 */
function WorkspaceAppShell({
  route,
  pending,
  loading,
  fallbackMode,
  currentAppId,
  extraBanner,
  children,
}: {
  route: string;
  pending: boolean;
  loading?: ReactNode;
  fallbackMode: "workspace" | "file";
  currentAppId?: string;
  extraBanner?: ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  const mobile = useFormFactor() === "mobile";
  const meta = useShellMeta();
  const mode = meta.mode === "immersive" ? "immersive" : fallbackMode === "file" ? "file" : meta.mode;
  const activeAppId = meta.appId ?? currentAppId;
  const Shell = appShellFrame();
  return (
    <Shell
      mode={mode}
      currentAppId={activeAppId}
      banner={<>
        <EmergencyStopBanner/>{extraBanner}
        {mobile && <div className="ow-app-notices" data-inline="" ref={workspaceAttentionHost}/>}
      </>}
      panels={<PanelButtons/>}
      status={<HeaderStatusWidgets/>}
      help={<WorkspaceHelpPlace/>}
      apps={activeAppId ? <AppsLauncherButton current={activeAppId}/> : undefined}
      account={<WorkspaceAccountPlace/>}
      theme={<Suspense fallback={null}><LazyThemeButton/></Suspense>}
      aside={<PanelHost/>}
      overlays={<Fragment key="overlays">
        <div className="ow-app-progress" data-active={pending || undefined} role="progressbar" aria-label={t("workspace.loadingPage")}/>
        {!mobile && <div style={{ display: "contents" }} ref={workspaceAttentionHost}/>}
        <AttentionHost/><FeedbackHost/><TooltipHost/>
      </Fragment>}
    >
      <PageBoundary route={route} fallback={<main className="message" role="alert">
        <p>{t("workspace.pageLoadFailed")}</p>
        <button type="button" className="primary" onClick={() => location.reload()}>{t("workspace.interface.reloadNow")}</button>
      </main>}>
        <Suspense fallback={<main className="message" role="status">{loading}</main>}>{children}</Suspense>
      </PageBoundary>
    </Shell>
  );
}

function TabTitle({ title }: { title: string }) {
  useEffect(() => { document.title = title; }, [title]);
  return null;
}

function WorkspacePage({ route: requested }: { route: string }) {
  // Defer only the address. Session, access and catalog changes must still take effect immediately.
  const route = useDeferredValue(requested);
  const pending = route !== requested;
  const localized = Boolean(useLocalizationPreferences());
  const t = useT();
  const form = useFormFactor();
  const [catalog, setCatalog] = useState<{ scope: string; files: WorkspaceFile[] }>();
  const [failure, setFailure] = useState<{ scope: string; reason: string }>();
  const who = useSession();
  const mustSignIn = Boolean(who && !who.principal);
  // Someone signed in to no organization has nothing of the workspace to see yet.
  const outside = Boolean(who?.principal && !who.principal.workspace);
  // Whose files to list is known once the server has said who this is, or that there is no server.
  const known = who !== undefined && !mustSignIn && !outside;
  const scope = known ? sessionScope(who) ?? "offline" : undefined;
  const files = catalog?.scope === scope ? catalog?.files : undefined;
  const error = failure?.scope === scope ? failure?.reason ?? "" : "";

  // Someone who arrives at the workspace root (`""` or `#/`) without naming a deep link, as after signing in,
  // starts where the start page policy or an app (`AppManifest.landing`) says: asked once for the initial load.
  const isRootHash = (hash: string) => hash === "" || hash === "#" || hash === "#/";
  const [landing, setLanding] = useState(() => isRootHash(window.location.hash));
  const servicesOff = who?.servicesOff;
  useEffect(() => {
    if (!landing || who === undefined) return;
    if (!who?.principal?.workspace) { setLanding(false); return; }
    let live = true;
    const bareRoot = window.location.hash === "" || window.location.hash === "#";
    void landingAddress(servicesOff, { bareRoot, packDefault: currentPack()?.capabilities?.defaultStartPage }).then((address) => {
      if (!live) return;
      // They may have navigated to a deep link while it was asked; a deep link always wins.
      if (address && isRootHash(window.location.hash)) window.location.replace(address);
      setLanding(false);
    });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landing, who === undefined, scope]);

  // The organization's brand is worn over the interface pack for every app (brand.ts), and read again when it changes.
  const rebrand = useRef<() => void>(undefined);
  const brand = scope && scope !== "offline" ? brandSource() : undefined;
  const signInBrand = mustSignIn || outside ? brandSource()?.signIn : undefined;
  useEffect(() => {
    if (!signInBrand) return;
    let live = true;
    void signInBrand().then(value => { if (live) applyBrand(value); }, () => { /* Keep the built-in mark. */ });
    return () => { live = false; applyBrand(undefined); };
  }, [signInBrand]);
  useEffect(() => {
    if (!scope || !brand) return;
    const { reload, stop } = followBrand(scope, brand);
    rebrand.current = reload;
    return () => { rebrand.current = undefined; stop(); };
  }, [scope, brand]);
  useLiveEvents(brand?.events ?? [], () => rebrand.current?.(), () => rebrand.current?.());

  // Reconcile the booted pack & appearance with the signed-in session (reloads cleanly across differing-pack orgs — AC2/AC17).
  const sessionOrgId = who?.principal?.workspace?.id;
  const sessionInterface = who?.interface;
  useEffect(() => {
    if (!sessionInterface) return;
    reconcileSessionInterface(sessionOrgId, sessionInterface);
  }, [sessionOrgId, sessionInterface]);

  // Live organization interface pack changes broadcast a non-blocking, deferrable reload banner (AC9).
  const [pendingPackName, setPendingPackName] = useState<string>();
  useLiveEvents(known ? [INTERFACE_CHANGED_EVENT] : [], (event) => {
    const data = event.data as { pack?: string; palette?: string; paletteLocked?: boolean } | undefined;
    if (!data) return;
    if (data.pack) persistOrgPack(data.pack, sessionOrgId);
    if (data.pack && data.pack !== currentPack()?.id) {
      setPendingPackName(packDescriptor(data.pack)?.name ?? data.pack);
    } else if (data.palette) {
      applyPalette(data.palette, { locked: Boolean(data.paletteLocked) });
    }
  });
  const interfaceReloadBanner = pendingPackName ? (
    <div className="ow-ui-banner ow-interface-reload" data-tone="info" role="status" aria-live="polite" data-testid="interface-reload-banner">
      <div className="ow-ui-banner-body">{t("workspace.interface.packChanged", { pack: pendingPackName })}</div>
      <div className="ow-ui-banner-actions">
        <button type="button" className="ow-ui-btn" data-variant="filled" data-size="sm" onClick={() => location.reload()}>{t("workspace.interface.reloadNow")}</button>
        <button type="button" className="ow-ui-btn" data-variant="text" data-size="sm" onClick={() => setPendingPackName(undefined)}>{t("workspace.interface.later")}</button>
      </div>
    </div>
  ) : undefined;

  const reloading = useRef<() => void>(undefined);
  useEffect(() => {
    if (!localized) return;
    const refresh = () => void refreshLocalization().catch(() => {});
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [localized]);
  // An organization's newly published texts show without a reload, in the version its context names (GLB-017).
  useLiveEvents(localized ? [catalogPublished.type] : [], () => void refreshLocalization().catch(() => {}));

  useEffect(() => {
    if (!scope) return;
    const { reload, stop } = catalogRefresh(listFiles,
      (files) => setCatalog({ scope, files }), (error) => setFailure({ scope, reason: errorText(error) }));
    reload();
    reloading.current = reload;
    const unsubscribe = subscribe(reload);
    return () => { stop(); unsubscribe(); reloading.current = undefined; };
  }, [scope]);
  // On a workspace server, what others change arrives over the live channel (K2): Drive's lists and the editor shell,
  // which show what this frame holds, follow it. Changes that come together are read once.
  const soon = useRef<number>(undefined);
  const reloadSoon = () => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; reloading.current?.(); }, 100);
  };
  useEffect(() => () => { window.clearTimeout(soon.current); soon.current = undefined; }, [scope]);
  useLiveEvents(known ? FILE_EVENTS : [], reloadSoon, reloadSoon);
  // A file opened from another app's page carries the way back in its address (CHAT-043).
  const { path, target: returnTo } = readReturn(route);
  const [, first = "", segment] = path.split("/");
  const id = first === "file" && segment ? fileIdInRoute(segment) : segment;
  const all = files ?? [];
  // A shared link (/d/<id>) arrives as #/open/<id>: the file, folder or project opens at its own address.
  const linked = first === "open" ? all.find((entry) => entry.id === id && !isTrashed(all, entry)) : undefined;
  useEffect(() => { if (linked) location.replace(filePath(linked)); }, [linked]);
  const opening = first === "file";
  const candidate = opening ? all.find((entry) => entry.id === id) : undefined;
  const file = candidate && !isTrashed(all, candidate) && !isContainer(candidate.kind) ? candidate : undefined;
  // Live can remove the file from the catalog before the editor's next
  // access check. Remember only this visit, never the previous file data.
  const openFile = file?.id;
  const [opened, setOpened] = useState<{ scope: string; id: string }>();
  useEffect(() => {
    if (openFile && scope && scope !== "offline") setOpened({ scope, id: openFile });
    else setOpened(previous => opening && previous?.scope === scope && previous?.id === id ? previous : undefined);
  }, [scope, opening, id, openFile]);
  const lost = opening && !candidate && opened && opened.scope === scope && opened.id === id;
  const unavailableTitle = lost ? "workspace.accessRemoved" : "workspace.fileUnavailable";
  const kind = file && kindById(file.kind);
  const app = opening ? file && appOfKind(file.kind) : appById(first) ?? homeApp();
  // The tab names the app, and before it what the app shows: the open file, or the page the app says it is on.
  const subject = opening ? file?.name ?? t(unavailableTitle) : app?.title?.(route, all, t);
  // What is open, for a reader such as Copilot: the app and the page, or the file, and nothing of what is inside them.
  // An editor that can say what is selected in it describes its surface over this one (surface.ts).
  const organization = who?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const openModule = (app && (app.service ?? app.id)) ?? "workspace";
  useEffect(() => provideSurface(() => ({
    moduleId: openModule, surfaceId: openFile ? `file:${openFile}` : `#${route}`,
    resources: openFile ? [{ workspace: organization, type: FILE_RESOURCE, id: openFile }] : [], providerId: GENERAL_CONTEXT,
  })), [openModule, openFile, route, organization]);
  const { productName: product, favicon } = useBrand() ?? {};
  const iconUrl = favicon?.url;
  useEffect(() => {
    if (!iconUrl) return;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!icon) return;
    const { href, type } = icon;
    icon.removeAttribute("type");
    icon.href = iconUrl;
    return () => { icon.type = type; icon.href = href; };
  }, [iconUrl]);
  const entryTitle = product ?? t("workspace.brand.name");
  const name = appName(app ?? homeApp());
  const appTitle = product ? `${name} - ${product}` : name;
  const tabTitle = mustSignIn ? `${t("workspace.signIn")} - ${entryTitle}` : outside ? `${t("workspace.noOrganization")} - ${entryTitle}` : subject ? `${subject} - ${appTitle}` : appTitle;
  const PageIdentity = !opening && files && known && !landing && app && !turnedOff(app, servicesOff) ? app.Identity : undefined;
  useEffect(() => { if (!PageIdentity) document.title = tabTitle; }, [PageIdentity, tabTitle]);

  if (/^\/setup(?:[/?]|$)/.test(route) && who !== undefined) {
    return <Suspense fallback={<main className="message" role="status"/>}><Setup route={route} who={who}/></Suspense>;
  }
  const link = linkRoute(route);
  if (link && who !== undefined && (mustSignIn || who?.principal)) {
    return <Suspense fallback={<main className="message" role="status"/>}>
      {link.kind === "join" ? <Join token={link.token} user={who?.principal?.user}/> : <Recover token={link.token}/>}
    </Suspense>;
  }
  if (mustSignIn) {
    // Signed in, and the organization requires a second step or a security key first (BP18): that step, and nothing else.
    return <Suspense fallback={<main className="message" role="status"/>}>{who!.owed ? <SignInOwed owed={who!.owed}/> : <SignIn methods={who!.methods}/>}</Suspense>;
  }
  if (outside) {
    return <Suspense fallback={<main className="message" role="status"/>}>
      <NoOrganization user={who!.principal!.user} invitations={who!.invitations ?? []}/>
    </Suspense>;
  }

  const joined = who?.principal?.workspace;
  if (joined && scope && /^\/onboarding(?:[/?]|$)/.test(route)) {
    return <Suspense fallback={<main className="message" role="status"/>}>
      <PersonalOnboarding key={scope} scope={scope} workspace={joined} who={who!}/>
    </Suspense>;
  }
  if (/^\/help(?:[/?]|$)/.test(route) && known) {
    return <><EmergencyStopBanner/><Suspense fallback={<main className="message" role="status"/>}>
      <HelpCentre route={route}/>
    </Suspense><FeedbackHost/><TooltipHost/></>;
  }
  if (joined && scope && route === `/welcome/${encodeURIComponent(joined.id)}`) {
    return <Suspense fallback={<main className="message" role="status"/>}>
      <MemberWelcome key={scope} scope={scope} workspace={joined} who={who!}/>
    </Suspense>;
  }
  // An app or a device asking for access to the account is answered before anything of the workspace is shown.
  if (/^\/(authorize|device)(\?|$)/.test(route) && who?.principal) {
    return <Suspense fallback={<main className="message" role="status"/>}><Consent route={route} user={who.principal.user}/></Suspense>;
  }
  // A tool asking to sign the person out of the workspace is answered here too (K8).
  if (/^\/end-session(\?|$)/.test(route) && who?.principal) {
    return <Suspense fallback={<main className="message" role="status"/>}><EndSession route={route} user={who.principal.user}/></Suspense>;
  }
  // A service the organization turned off says so where its app would be (EXT-11); the server refuses it anyway.
  if (route.startsWith("/first-day/") && who?.principal?.workspace) {
    return <Suspense fallback={<main className="message" role="status"/>}><FirstDayLink key={scope + route} session={who} route={route}/></Suspense>;
  }
  const off = (shown: AppManifest | undefined) => shown && (
    turnedOff(shown, who?.servicesOff)
    || (shown.requiresSuite && (!shown.requiresModel || Boolean(who?.modelsConfigured)) && !isSuiteEnabled(who, shown.requiresSuite))
  )
    ? <main className="message"><h1>{t("workspace.serviceOff", { app: appName(shown) })}</h1><p>{t("workspace.serviceOffHint")}</p><a href="#/files">{t("workspace.backToFiles")}</a></main>
    : undefined;
  if (!files || (landing && !error)) return <main className="message" role={error ? "alert" : "status"}>{error ? t(error) : t("workspace.openingYourWorkspace")}</main>;
  // A file that opens nothing for this person may be one they can ask for: the app that keeps files says how (AGP-033).
  const Unavailable = scope !== "offline" && id ? unavailableFileOf() : undefined;
  const unavailable = <main className="message"><h1>{t(unavailableTitle)}</h1>
    {Unavailable && id && <Suspense fallback={null}><Unavailable key={id} id={id}/></Suspense>}
    <a href="#/files">{t("workspace.backToFiles")}</a></main>;
  if (first === "open") return linked ? <main className="message" role="status"/> : unavailable;
  if (opening) {
    if (!file) return unavailable;
    // A file can outlive its app: the catalog keeps it, and it opens again once the app is installed.
    if (!kind) return <main className="message"><h1>{t("workspace.theAppThatOpensThisFile")}</h1><a href="#/files">{t("workspace.backToFiles")}</a></main>;
    const fileApp = appOfKind(file.kind);
    const refused = off(fileApp);
    if (refused) return refused;
    const parents = ancestry(all, file);
    const back = parents.length ? filePath(parents[parents.length - 1]) : "#/files";
    // The shared editor shell coordinates remounts with open dialogs and pending saves.
    const View = viewFor(kind, form) ?? EditorShell;
    return (
      <WorkspaceAppShell route={route} pending={pending} loading={kind.editor && t("workspace.loadingEditor")}
        fallbackMode="file" currentAppId={fileApp?.id} extraBanner={interfaceReloadBanner}>
        <View key={View === EditorShell ? file.id : `${file.id}:${form}`} file={file} files={all} back={back} {...(returnTo ? { returnTo } : {})}/>
      </WorkspaceAppShell>
    );
  }
  const shown = app ?? homeApp();
  const refused = off(shown);
  if (refused) return refused;
  // A dedicated mobile page has its own component type. A shared page keeps its state on resize.
  const Page = pageFor(shown, form);
  const inAccountShell = Boolean(shown.account?.(who?.principal?.workspace));
  const pageNode = <Page key={shown.id} app={shown} route={route} files={all}/>;
  return (
    <WorkspaceAppShell route={route} pending={pending} fallbackMode="workspace" currentAppId={shown.id} extraBanner={interfaceReloadBanner}>
      {PageIdentity && <PageIdentity>{identity =>
        <TabTitle title={identity ? `${appIdentityName(shown, identity)} - ${appTitle}` : tabTitle}/>
      }</PageIdentity>}
      {inAccountShell ? <AccountShell app={shown}>{pageNode}</AccountShell> : pageNode}
    </WorkspaceAppShell>
  );
}
