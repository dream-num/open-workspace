import { ICommandService, IMentionIOService, LocaleService, ObjectPermissionService, UniverInstanceType, UserManagerService, type Plugin, type PluginCtor, type Univer } from "@univerjs/core";
import { UniverThreadCommentPlugin } from "@univerjs/thread-comment";
import { ISidebarService } from "@univerjs/ui";
import type { FUniver } from "@univerjs/core/facade";
import "@univerjs/thread-comment/facade";
import "@univerjs/ui/facade";
import { UniverCollaborationPlugin } from "@univerjs-pro/collaboration";
import { CollaborationController, CollaborationStatus, DataLoaderService, getLocalCacheKey, ILocalCacheService, MemberService, UniverCollaborationClientPlugin } from "@univerjs-pro/collaboration-client";
import { BrowserCollaborationSocketService, UniverCollaborationClientUIPlugin } from "@univerjs-pro/collaboration-client-ui";
import { UniverThreadCommentDataSourcePlugin } from "@univerjs-pro/thread-comment-datasource";
import { UnitObject } from "@univerjs/protocol";
import { catchError, distinctUntilChanged, EMPTY, from, map, of, startWith, switchMap } from "rxjs";
import "@univerjs-pro/collaboration-client-ui/lib/index.css";
import "./collaboration.css";
import { flushCollaborationCache, waitForCollaborationFlush } from "./collaboration-cache";
import type { CollaborationState } from "@open-workspace/client-core/editor/session";
import { isFileOffline } from "@open-workspace/client-core/home/offline";
import type { Locale } from "@open-workspace/client-core/i18n";
import type { FileCapabilities } from "@open-workspace/core/access";
import { routes } from "@open-workspace/core/api";
import { isPresentableKind, type PresentableKind } from "@open-workspace/core/call-presentation";
import { officeReviewCapabilities, type DocumentWorktree } from "@open-workspace/core/office-review";
import type { OfficeKind } from "./kinds";
import type { OfficeMountOptions } from "./session";
import { agentApp, onAgentPage, setAgentApp, takeHeldToken } from "./agent-page";
import { WorkspaceMentionIOService } from "./mention-io";
import { translateText } from "@open-workspace/client-core/i18n";
import { type PackLanguage, packLanguage, univerLocale } from "./commands";

/*
 * The editors on the workspace server's collaboration (W8; modules/office/server/collaboration.ts). Every product
 * registers the same client after its own plugins: the socket to the server's rooms, Univer's answer to what the
 * person may do there (the server asks the workspace), comments kept on the server, and the version history of the
 * product. The document is then loaded from the server rather than made here, and its changes are confirmed by the
 * server rather than saved by the shell. This file loads only when a document is opened that way.
 */

const base = () => `${window.location.origin}/universer-api`;

/** Each product's version history, loaded with it. */
const histories = {
  sheet: () => import("@univerjs-pro/sheets-history-ui").then((module) => ({ plugin: module.UniverSheetsHistoryUIPlugin, open: "univer.operation.toggle-edit-history" })),
  doc: () => import("@univerjs-pro/docs-history-ui").then((module) => ({ plugin: module.UniverDocsHistoryUIPlugin, open: "docs-history-ui.operation.open" })),
  slide: () => import("@univerjs-pro/slides-history-ui").then((module) => ({ plugin: module.UniverSlidesHistoryUIPlugin, open: "slides-history-ui.operation.open" })),
  base: () => import("@univerjs-pro/bases-history-ui").then((module) => ({ plugin: module.UniverBasesHistoryUIPlugin, open: "bases-history-ui.operation.open" })),
  board: () => import("@univerjs-pro/boards-history-ui").then((module) => ({ plugin: module.UniverBoardsHistoryUIPlugin, open: "boards-history-ui.operation.open" })),
};
const historyOf = (kind: OfficeKind) => kind === "smartdoc" ? histories.doc : kind === "pdf" ? undefined : histories[kind];
// Docs and Slides render their history panel with edit-history-ui's shared styles.
const historyStyles: Record<string, () => Promise<unknown>> = {
  sheet: () => import("@univerjs-pro/sheets-history-ui/lib/index.css"),
  doc: () => import("@univerjs-pro/edit-history-ui/lib/index.css"),
  slide: () => import("@univerjs-pro/edit-history-ui/lib/index.css"),
  base: () => import("@univerjs-pro/bases-history-ui/lib/index.css"),
  board: () => import("@univerjs-pro/boards-history-ui/lib/index.css"),
};

/**
 * Extra headless plugins registered in the history viewer's child Univer so replaying changesets that include
 * comments, TOCs, structured fields or references never fails with an unregistered mutation command.
 */
async function historyViewerPlugins(kind: OfficeKind): Promise<Array<[PluginCtor<Plugin>, object?]> | undefined> {
  if (kind === "sheet" || kind === "pdf") return undefined;
  const plugins: Array<[PluginCtor<Plugin>, object?]> = [[UniverThreadCommentPlugin as PluginCtor<Plugin>]];
  if (kind === "doc" || kind === "smartdoc") {
    const [{ UniverDocsTocPlugin }, { UniverDocsSdtPlugin }, { UniverDocsAdvancedPreset }] = await Promise.all([
      import("@univerjs/docs-toc"),
      import("@univerjs-pro/docs-sdt"),
      import("@univerjs/preset-docs-advanced"),
    ]);
    plugins.push([UniverDocsTocPlugin as PluginCtor<Plugin>], [UniverDocsSdtPlugin as PluginCtor<Plugin>]);
    const reference = UniverDocsAdvancedPreset().plugins
      .map((entry) => Array.isArray(entry) ? entry[0] : entry)
      .find((plugin) => (plugin as PluginCtor<Plugin>).pluginName === "UNIVER_DOCS_REFERENCE_PLUGIN");
    if (reference) plugins.push([reference as PluginCtor<Plugin>]);
  }
  return plugins;
}

type Pack = () => Promise<{ default: object }>;
const historyTexts: Record<string, Record<PackLanguage, Pack>> = {
  sheet: {
    "en-US": () => import("@univerjs-pro/sheets-history-ui/locale/en-US"),
    "zh-CN": () => import("@univerjs-pro/sheets-history-ui/locale/zh-CN"),
    "ja-JP": () => import("@univerjs-pro/sheets-history-ui/locale/ja-JP"),
    "zh-TW": () => import("@univerjs-pro/sheets-history-ui/locale/zh-TW"),
    "ko-KR": () => import("@univerjs-pro/sheets-history-ui/locale/ko-KR"),
    "fr-FR": () => import("@univerjs-pro/sheets-history-ui/locale/fr-FR"),
    "es-ES": () => import("@univerjs-pro/sheets-history-ui/locale/es-ES"),
    "de-DE": () => import("@univerjs-pro/sheets-history-ui/locale/de-DE"),
    "pt-BR": () => import("@univerjs-pro/sheets-history-ui/locale/pt-BR"),
    "ar-SA": () => import("@univerjs-pro/sheets-history-ui/locale/ar-SA"),
  },
  doc: {
    "en-US": () => import("@univerjs-pro/docs-history-ui/locale/en-US"),
    "zh-CN": () => import("@univerjs-pro/docs-history-ui/locale/zh-CN"),
    "ja-JP": () => import("@univerjs-pro/docs-history-ui/locale/ja-JP"),
    "zh-TW": () => import("@univerjs-pro/docs-history-ui/locale/zh-TW"),
    "ko-KR": () => import("@univerjs-pro/docs-history-ui/locale/ko-KR"),
    "fr-FR": () => import("@univerjs-pro/docs-history-ui/locale/fr-FR"),
    "es-ES": () => import("@univerjs-pro/docs-history-ui/locale/es-ES"),
    "de-DE": () => import("@univerjs-pro/docs-history-ui/locale/de-DE"),
    "pt-BR": () => import("@univerjs-pro/docs-history-ui/locale/pt-BR"),
    "ar-SA": () => import("@univerjs-pro/docs-history-ui/locale/ar-SA"),
  },
  slide: {
    "en-US": () => import("@univerjs-pro/slides-history-ui/locale/en-US"),
    "zh-CN": () => import("@univerjs-pro/slides-history-ui/locale/zh-CN"),
    "ja-JP": () => import("@univerjs-pro/slides-history-ui/locale/ja-JP"),
    "zh-TW": () => import("@univerjs-pro/slides-history-ui/locale/zh-TW"),
    "ko-KR": () => import("@univerjs-pro/slides-history-ui/locale/ko-KR"),
    "fr-FR": () => import("@univerjs-pro/slides-history-ui/locale/fr-FR"),
    "es-ES": () => import("@univerjs-pro/slides-history-ui/locale/es-ES"),
    "de-DE": () => import("@univerjs-pro/slides-history-ui/locale/de-DE"),
    "pt-BR": () => import("@univerjs-pro/slides-history-ui/locale/pt-BR"),
    "ar-SA": () => import("@univerjs-pro/slides-history-ui/locale/ar-SA"),
  },
  base: {
    "en-US": () => import("@univerjs-pro/bases-history-ui/locale/en-US"),
    "zh-CN": () => import("@univerjs-pro/bases-history-ui/locale/zh-CN"),
    "ja-JP": () => import("@univerjs-pro/bases-history-ui/locale/ja-JP"),
    "zh-TW": () => import("@univerjs-pro/bases-history-ui/locale/zh-TW"),
    "ko-KR": () => import("@univerjs-pro/bases-history-ui/locale/ko-KR"),
    "fr-FR": () => import("@univerjs-pro/bases-history-ui/locale/fr-FR"),
    "es-ES": () => import("@univerjs-pro/bases-history-ui/locale/es-ES"),
    "de-DE": () => import("@univerjs-pro/bases-history-ui/locale/de-DE"),
    "pt-BR": () => import("@univerjs-pro/bases-history-ui/locale/pt-BR"),
    "ar-SA": () => import("@univerjs-pro/bases-history-ui/locale/ar-SA"),
  },
  board: {
    "en-US": () => import("@univerjs-pro/boards-history-ui/locale/en-US"),
    "zh-CN": () => import("@univerjs-pro/boards-history-ui/locale/zh-CN"),
    "ja-JP": () => import("@univerjs-pro/boards-history-ui/locale/ja-JP"),
    "zh-TW": () => import("@univerjs-pro/boards-history-ui/locale/zh-TW"),
    "ko-KR": () => import("@univerjs-pro/boards-history-ui/locale/ko-KR"),
    "fr-FR": () => import("@univerjs-pro/boards-history-ui/locale/fr-FR"),
    "es-ES": () => import("@univerjs-pro/boards-history-ui/locale/es-ES"),
    "de-DE": () => import("@univerjs-pro/boards-history-ui/locale/de-DE"),
    "pt-BR": () => import("@univerjs-pro/boards-history-ui/locale/pt-BR"),
    "ar-SA": () => import("@univerjs-pro/boards-history-ui/locale/ar-SA"),
  },
};
// The history panel itself is one package that every product but Sheets draws its history with. The products' packs
// name their own changes only, so its words are loaded beside them.
const historyPanelTexts: Record<PackLanguage, Pack> = {
  "en-US": () => import("@univerjs-pro/edit-history-ui/locale/en-US"),
  "zh-CN": () => import("@univerjs-pro/edit-history-ui/locale/zh-CN"),
  "ja-JP": () => import("@univerjs-pro/edit-history-ui/locale/ja-JP"),
  "zh-TW": () => import("@univerjs-pro/edit-history-ui/locale/zh-TW"),
  "ko-KR": () => import("@univerjs-pro/edit-history-ui/locale/ko-KR"),
  "fr-FR": () => import("@univerjs-pro/edit-history-ui/locale/fr-FR"),
  "es-ES": () => import("@univerjs-pro/edit-history-ui/locale/es-ES"),
  "de-DE": () => import("@univerjs-pro/edit-history-ui/locale/de-DE"),
  "pt-BR": () => import("@univerjs-pro/edit-history-ui/locale/pt-BR"),
  "ar-SA": () => import("@univerjs-pro/edit-history-ui/locale/ar-SA"),
};
const clientTexts: Record<PackLanguage, Pack> = {
  "en-US": () => import("@univerjs-pro/collaboration-client-ui/locale/en-US"),
  "zh-CN": () => import("@univerjs-pro/collaboration-client-ui/locale/zh-CN"),
  "ja-JP": () => import("@univerjs-pro/collaboration-client-ui/locale/ja-JP"),
  "zh-TW": () => import("@univerjs-pro/collaboration-client-ui/locale/zh-TW"),
  "ko-KR": () => import("@univerjs-pro/collaboration-client-ui/locale/ko-KR"),
  "fr-FR": () => import("@univerjs-pro/collaboration-client-ui/locale/fr-FR"),
  "es-ES": () => import("@univerjs-pro/collaboration-client-ui/locale/es-ES"),
  "de-DE": () => import("@univerjs-pro/collaboration-client-ui/locale/de-DE"),
  "pt-BR": () => import("@univerjs-pro/collaboration-client-ui/locale/pt-BR"),
  "ar-SA": () => import("@univerjs-pro/collaboration-client-ui/locale/ar-SA"),
};

/** The texts of the collaboration client and of the product's history, in the editor's language. */
async function texts(kind: OfficeKind, locale: Locale) {
  const language = packLanguage(locale);
  const history = historyTexts[kind === "smartdoc" ? "doc" : kind]?.[language];
  const panel = kind === "sheet" || kind === "pdf" ? undefined : historyPanelTexts[language];
  return (await Promise.all([clientTexts[language](), history?.(), panel?.()])).filter((pack) => pack !== undefined).map((pack) => pack!.default);
}

/** A plugin as `createUniver` and `registerPlugin` take it: alone, or with its configuration. */
type Entry = [PluginCtor<Plugin>, object | undefined];

/**
 * The collaboration client's plugins, to register after the product's own and before the Facade is made: the
 * Facade of the client needs them from its start. `withCore` adds the collaboration core, for a Univer that does
 * not have it yet. Answers them and the command that opens the version history.
 */
export async function collaborationPlugins(
  kind: OfficeKind,
  container: HTMLElement,
  withCore: boolean,
  protectedFile = false,
  unit?: string,
  view?: OfficeMountOptions["view"],
  presentation?: OfficeMountOptions["presentation"],
  fileCapabilities?: FileCapabilities,
) {
  // The session's ticket and WebSocket name the unit, as its other requests do in their paths, so that the way in of
  // a cluster sends them to the collab process its consistent hashing gives the unit (N4, cluster/gateway.ts): the
  // sessions of one document meet on one process, which is also what a Univer license for one node needs.
  const forUnit = unit ? `?unitID=${encodeURIComponent(unit)}` : "";
  const presenting = Boolean(presentation);
  // A worktree of the document (AP5), opened at `#/file/<id>/worktree/<worktree id>`: the SDK's Worktree client gives
  // the worktree's own snapshot, changeset and session addresses, so a person with edit access works in an agent's
  // worktree as in the document, beside the agent. On a browser agent's page, the worktree is the agent's own, which
  // the workspace answers its app. Loaded only then, so that no other document carries it.
  const worktree = view || presenting ? undefined : unit && onAgentPage(unit, window.location.hash) ? await agentWorktree(unit) : unit ? worktreeIn(unit) : undefined;
  const branch = worktree ? (await import("@univerjs-pro/collaboration-worktree-client")).createWorktreeCollaborationConfig({ origin: window.location.origin, worktreeID: worktree }) : undefined;
  // The history viewer mounts inside the editor's container, which it finds by id. A document only shown has none.
  container.id ||= `univer-${crypto.randomUUID()}`;
  const history = view || presenting ? undefined : await historyOf(kind)?.();
  if (history) await historyStyles[kind === "smartdoc" ? "doc" : kind]?.();
  const viewerPlugins = history ? await historyViewerPlugins(kind) : undefined;
  const plugins: Entry[] = [
    ...(withCore ? [[UniverCollaborationPlugin as PluginCtor<Plugin>, undefined] as Entry] : []),
    [UniverCollaborationClientPlugin, {
      socketService: BrowserCollaborationSocketService,
      // A protected file, a call presentation (AGH-131), or a file not marked available offline keeps no offline cache.
      enableOfflineEditing: !protectedFile && !view && !presenting && Boolean(unit && isFileOffline(unit, protectedFile)),
      // Several tabs of one person each take part on their own, as several people do.
      enableSingleActiveInstanceLock: false,
      enableAuthServer: true,
      // A document only shown, or a follower without edit/comment rights (view-only presentation, Drive viewer, or
      // temporary viewer), is held view-only via `/authz/view`; a follower with own Drive edit or comment rights uses
      // `/authz` so Univer enforces their exact Drive permissions (AGH-136, AGH-137).
      authzUrl: view || (presentation?.role === "follower" && !(fileCapabilities?.canEdit || fileCapabilities?.canComment))
        ? `${base()}/authz/view`
        : `${base()}/authz`,
      // The people the SDK asks for come from the workspace's directory: its own source asks a route the workspace
      // does not serve (MN2, mention-io.ts).
      override: [[IMentionIOService, { useClass: WorkspaceMentionIOService }], ...view?.override ?? []],
      // Protected parts beyond a workbook's ranges and sheets (PP1, decision 0095), which every editor of the SDK but
      // the PDF's offers. The workspace answers each as a part under the file and checks every change against it. The
      // document itself is among them: an editor asks about the parts of a document only once it asked about that.
      objectPermissionTypes: [
        UnitObject.Document, UnitObject.Slide, UnitObject.Base, UnitObject.Board,
        UnitObject.DocumentSection, UnitObject.DocumentParagraph, UnitObject.DocumentEntity, UnitObject.SlidePage, UnitObject.SlideMaster, UnitObject.SlideElement,
        UnitObject.BaseTable, UnitObject.BaseField, UnitObject.BaseRecord, UnitObject.BaseView, UnitObject.BaseDashboard, UnitObject.BoardElement,
      ],
      // Shown from the SDK's own configuration, such as the merge preview's snapshot in memory: no session, no saves.
      ...(view ? { enableCollaboration: false } : {}),
      snapshotServerUrl: view?.snapshotServerUrl ?? branch?.snapshotServerUrl ?? `${base()}/snapshot`,
      collabSubmitChangesetUrl: branch?.collabSubmitChangesetUrl ?? `${base()}/comb`,
      collabWebSocketUrl: `${branch?.collabWebSocketUrl ?? `${base().replace(/^http/, "ws")}/comb/connect`}${forUnit}`,
      loginUrlKey: `${window.location.origin}/`,
      // A picture is uploaded for the unit in focus, which is this document, and kept as a part of its Drive file (OD2).
      // Its address names the document too: a copy owns pictures of the same names, under its own access.
      uploadFileServerUrl: `${base()}/stream/file/upload`,
      signUrlServerUrl: `${base()}/file/{fileID}/sign-url${forUnit}`,
      downloadEndpointUrl: `${window.location.origin}/`,
      wsSessionTicketUrl: `${branch?.wsSessionTicketUrl ?? `${base()}/user/session-ticket`}${forUnit}`,
      sendChangesetTimeout: 200,
    }],
    // The editor shell answers a conflict itself (ENT-001): it keeps what the person changed as a draft and offers to
    // compare, keep theirs or keep theirs as a copy, where the SDK's own notice would only offer to reload.
    [UniverCollaborationClientUIPlugin, { enableDefaultConflictUI: false }],
    [UniverThreadCommentDataSourcePlugin, undefined],
    ...(history ? [[history.plugin, {
      univerContainerId: container.id,
      historyServerUrl: `${base()}/history`,
      ...(viewerPlugins ? { viewerPlugins } : {}),
    }] as Entry] : []),
  ];
  return { plugins, openHistory: history?.open, worktree };
}

/**
 * The worktree a browser agent's page writes (AGP-053): the workspace answers the app whose token the page holds with
 * its own worktree of the document. Where the document keeps none for it, because its agent changes need no review or
 * the organization offers no worktrees, the page opens the document itself, still as the app, and the server decides
 * what the app may change there, as it does for every request of this page.
 */
async function agentWorktree(unit: string): Promise<string | undefined> {
  // The page's token is taken once, here, and kept from now on by this editor alone (`prepare` takes it next).
  const token = takeHeldToken(unit);
  if (!token) throw new Error("This page is for a browser agent: open it with ?token= and the access token of the app the agent is.");
  appTokens.set(unit, token);
  const response = await fetch(routes.capability(officeReviewCapabilities.open), {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: unit }), cache: "no-store",
  });
  const body = await response.json().catch(() => ({})) as Partial<DocumentWorktree> & { code?: string; message?: string };
  const by = body.written?.by;
  // The page says whom it works as: the app, or for a service account the account itself.
  setAgentApp(unit, response.ok ? by?.app?.name ?? by?.agent?.name ?? by?.name ?? "" : "");
  if (response.ok && body.id) return body.id;
  if (body.code === "invalid_input" || body.code === "not_enabled") return undefined;
  throw new Error(body.message ?? response.statusText);
}

/** The app's token of an agent's page, between taking it from the page and handing it to its editor's HTTP service. */
const appTokens = new Map<string, string>();

/** The worktree of `unit` the page's address opens, if it names one: `#/file/<unit>/worktree/<worktree id>`. */
export function worktreeIn(unit: string) {
  const [, first, id, part, worktree] = window.location.hash.replace(/^#/, "").split("?")[0].split("/");
  return first === "file" && id === unit && part === "worktree" && worktree ? decodeURIComponent(worktree) : undefined;
}

/** Registers plugins as `collaborationPlugins` answers them, on a Univer made in plugin mode. */
export function register(univer: Univer, plugins: Entry[]) {
  for (const [plugin, config] of plugins) univer.registerPlugin(plugin, config as never);
}

/** Stashes the Univer instance for a call presentation mount so `registry.ts` can attach `PresentationBridge`. */
const presentationTargets = new WeakMap<HTMLElement, { univer: Univer; kind: PresentableKind; fileId: string }>();

export function registerPresentationTarget(container: HTMLElement, univer: Univer, kind: PresentableKind, fileId: string) {
  presentationTargets.set(container, { univer, kind, fileId });
}

export function takePresentationTarget(container: HTMLElement) {
  const found = presentationTargets.get(container);
  presentationTargets.delete(container);
  return found;
}

/** The person the client works as, and its texts in the editor's language. */
export async function prepare(univer: Univer, api: FUniver, kind: OfficeKind, options: OfficeMountOptions, file?: { id: string; protected?: boolean }, container?: HTMLElement) {
  const { user } = options.collaboration!;
  const injector = univer.__getInjector();
  // A protected file, a call presentation (AGH-131), or a file not marked available offline disables local cache before load.
  const disableCache = Boolean(file?.protected || options.view || options.presentation || (file && !isFileOffline(file.id, file.protected)));
  if (disableCache) {
    const cache = injector.get(ILocalCacheService);
    cache.disableLocalCache();
    // Turned off, the SDK's cache still saves a tab's waiting changes, and copies them aside, when a change meets a
    // conflict: for a protected file nothing is kept, on this instance alone, whatever path asks (EAT-09).
    if (file?.protected || options.view || options.presentation) {
      cache.saveOfflineData = async () => false;
      cache.updateOfflineData = () => undefined;
      cache.backupOfflineData = async () => undefined;
      cache.loadOfflineData = async () => null;
    }
    if (file && (file.protected || !isFileOffline(file.id, file.protected))) {
      await Promise.all([cache.clearOfflineData(file.id, null), cache.clearOfflineData(file.id, user.id)]).catch(() => undefined);
    }
  }
  if (options.presentation && container && file && isPresentableKind(kind)) {
    registerPresentationTarget(container, univer, kind, file.id);
  }
  // A browser agent's page: every request of the collaboration client, its session's ticket first, carries the app's
  // token, so that the server sees the app the agent is and not the person whose browser it drives (AGP-053).
  const token = file && !options.view && !options.presentation ? appTokens.get(file.id) : undefined;
  if (file && token) {
    appTokens.delete(file.id);
    await asTheApp(univer, token);
    if (container) univer.onDispose(workingAs(container, file.id, options.locale));
  }
  if (file && kind !== "pdf" && !options.view && !options.presentation && !token) {
    const { registerCommentMedia } = await import("./comment-media");
    registerCommentMedia(api, file.id);
  }
  for (const pack of await texts(kind, options.locale)) injector.get(LocaleService).load({ [univerLocale(options.locale)]: pack as never });
  if (file) {
    // Only the document that is open has protected parts. The small documents an editor types in, a cell's, the formula
    // bar's, a comment's, are units of the same kinds, and the server, which knows none of them, would refuse each.
    const objects = injector.get(ObjectPermissionService);
    const supports = objects.supports.bind(objects);
    objects.supports = (target) => target.unitId === file.id && supports(target);
  }
  // Whom a protection names is chosen with the workspace's picker of people, in the editor's own panels (PP1).
  if (file && kind !== "pdf" && !options.view && !options.presentation) await (await import("./parts-ui")).sharedPartPeople(univer, kind, file.id);
  injector.get(UserManagerService).setCurrentUser({ userID: user.id, name: user.name, avatar: user.avatar ?? "" });
}

/*
 * The SDK's Facade for collaboration is left out on purpose: its extension of `FUniver` asks every Univer made
 * afterwards for the collaboration client, and the page also makes short-lived editors without one, to convert an
 * upload or fill a template. The few calls the editors need go to the client's services instead.
 */

const types: Record<OfficeKind, UniverInstanceType> = {
  sheet: UniverInstanceType.UNIVER_SHEET, doc: UniverInstanceType.UNIVER_DOC, smartdoc: UniverInstanceType.UNIVER_DOC,
  slide: UniverInstanceType.UNIVER_SLIDE, base: UniverInstanceType.UNIVER_BASE, board: UniverInstanceType.UNIVER_BOARD, pdf: UniverInstanceType.UNIVER_PDF,
};

/**
 * The line over a browser agent's page that says whom it works as (AGP-053), so that a person who opened someone's
 * link with a token sees that what they change here is the app's. Answers how to take it away.
 */
function workingAs(container: HTMLElement, file: string, locale: Locale) {
  const name = agentApp(file);
  const banner = document.createElement("div");
  banner.className = "office-agent-banner";
  banner.setAttribute("role", "status");
  banner.appendChild(document.createElement("span")).textContent = name
    ? translateText("office.agent.banner", "Working as {app}: what is changed here is the app's, and its changes to a reviewed document wait for a person's review.", locale, { app: name })
    : translateText("office.agent.bannerUnnamed", "Working as an app: what is changed here is the app's, and its changes to a reviewed document wait for a person's review.", locale);
  // The line stands over the editor's top edge, whatever the product draws there.
  if (getComputedStyle(container).position === "static") container.style.position = "relative";
  container.append(banner);
  return () => banner.remove();
}

/**
 * The collaboration client's requests with an app's token. The client asks through Univer's HTTP service, whose
 * interceptors see each request; only those to this workspace get the token, and the person's own requests of the
 * page, which do not go through this editor's Univer, stay theirs.
 */
async function asTheApp(univer: Univer, token: string) {
  // Univer's network package is the docs preset's; this chunk loads on a browser agent's page alone.
  const { HTTPService } = await import("@univerjs/preset-docs-core");
  const interceptor = univer.__getInjector().get(HTTPService).registerHTTPInterceptor({
    priority: 100,
    interceptor: (request, next) => {
      if (new URL(request.url, window.location.href).origin === window.location.origin) request.headers.set("Authorization", `Bearer ${token}`);
      return next(request);
    },
  });
  // The token goes with the editor.
  univer.onDispose(() => interceptor.dispose());
}

/**
 * Loads the file's unit from the server and, unless it is only shown, waits until it takes part; answers whether it
 * was there.
 */
export async function loadUnit(univer: Univer, kind: OfficeKind, id: string, together = true) {
  const injector = univer.__getInjector();
  if (!await injector.get(DataLoaderService).loadUnit(id, types[kind])) return false;
  if (together) await injector.get(CollaborationController).readyForCollab(id);
  return true;
}

/** Where the document stands with the server, in the shell's terms. */
export function collaborationState(univer: Univer, api: FUniver, unitId: string, openHistory: string | undefined): CollaborationState {
  const injector = univer.__getInjector();
  const controller = injector.get(CollaborationController);
  const cache = injector.get(ILocalCacheService);
  const self = injector.get(UserManagerService).getCurrentUser()?.userID;
  const cacheKey = getLocalCacheKey(unitId, self);

  const pendingCache = () => cache.saveTaskMap.has(cacheKey);
  const pending = () => controller.hasWritePending(unitId);
  const acknowledged = () => pending() ? "saving" as const : "saved" as const;
  const status = () => controller.getCollabEntity(unitId)?.state.status ?? CollaborationStatus.NOT_COLLAB;
  return {
    people(listener) {
      const members = injector.get(MemberService);
      const room = controller.getCollabEntity$(unitId).pipe(
        switchMap(entity => entity?.status$ ?? of(CollaborationStatus.NOT_COLLAB)),
        map(status => status !== CollaborationStatus.NOT_COLLAB && status !== CollaborationStatus.OFFLINE && status !== CollaborationStatus.CONFLICT),
        distinctUntilChanged(),
        switchMap(connected => connected ? members.waitForRoom$(unitId).pipe(switchMap(room => room.members$)) : of(undefined)),
      ).subscribe(present => {
        // The SDK identifies connections separately. Two tabs from one person have a single portrait in the header.
        const people = new Map<string, { id: string; name: string }>();
        for (const member of present?.values() ?? []) {
          if (member.userID && member.userID !== self && member.name) people.set(member.userID, { id: member.userID, name: member.name });
        }
        listener([...people.values()]);
      });
      return () => room.unsubscribe();
    },
    watch(listener) {
      const subscription = controller.getCollabEntity$(unitId).pipe(
        switchMap((entity) => entity?.status$ ?? of(CollaborationStatus.NOT_COLLAB)),
        switchMap((now) => {
          if (now === CollaborationStatus.SYNCED) {
            // Acknowledgement queues a write to the SDK's offline cache. Until it finishes, a reload can
            // replay an edit the server already committed. A newer status cancels this notification.
            if (!pendingCache()) return of(acknowledged());
            return from(flushCollaborationCache(cache, cacheKey, Date.now() + 30_000)).pipe(
              map(acknowledged), catchError(() => of("error" as const)), startWith("saving" as const),
            );
          }
          if (now === CollaborationStatus.NOT_COLLAB) return of("saved" as const);
          if (now === CollaborationStatus.OFFLINE) return of("offline" as const);
          return of(now === CollaborationStatus.CONFLICT ? "conflict" as const : "saving" as const);
        }),
      ).subscribe(listener);
      return () => subscription.unsubscribe();
    },
    // The status follows an edit a moment after it is made, so what waits to be sent is asked as well. Someone who
    // only reads takes part without sending anything, and has nothing to wait for.
    async flush(options) {
      await waitForCollaborationFlush({ status, pending, cache, cacheKey }, options);
    },
    pending,
    pendingCache,
    // Told once a unit enters the SDK's conflict, after its offline cache was cleared: the local edits the server had not
    // acknowledged are what the shell keeps as a draft (Editor.tsx).
    conflicts(listener) {
      const subscription = controller.getCollabEntity$(unitId).pipe(switchMap((entity) => entity?.conflict$ ?? EMPTY)).subscribe((conflict) => {
        const local = conflict.localChanges;
        listener({ reason: conflict.reason, unsaved: Boolean(local && (local.awaitingChangeset || local.mutations.length)) });
      });
      return () => subscription.unsubscribe();
    },
    // The history viewer registers its command once it has started, and not at all on phones: until it has, the
    // button says it is not available.
    get history() {
      return openHistory && injector.get(ICommandService).hasCommand(openHistory) ? () => {
        if (injector.has(ISidebarService) && injector.get(ISidebarService).visible) {
          injector.get(ISidebarService).close();
        }
        return api.executeCommand(openHistory);
      } : undefined;
    },
  };
}
