import type { NotificationSource, NotificationView } from "@open-workspace/core/notification";
import type { IconComponent } from "./ui/symbol";
import type { ComponentType, ReactNode } from "react";
import type { FileCapabilities } from "@open-workspace/core/access";
import type { AgentFace, FaceState } from "@open-workspace/core/agent-face";
import type { CoverUnit, Scope } from "@open-workspace/core/api";
import type { ApprovalFormSchema, ApprovalTemplateView } from "@open-workspace/core/approvals";
import type { FeatureSuiteId } from "@open-workspace/core/feature-suites";
import type { ReturnTarget } from "@open-workspace/core/navigation";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import type { ResourceLinkDeclaration } from "@open-workspace/core/resource-links";
import { registerResourceLinks, resetResourceLinks } from "./resource-links";
import type { BrandSource } from "./brand";
import { callCapability } from "./capabilities";
import type { EditorModule } from "./editor/session";
import type { FormFactor } from "./formFactor";
import { translate, translateText, type Locale } from "./i18n";
import { containers, isContainer, type Kind, type WorkspaceFile } from "./model";

/*
 * Apps and the kinds of file they make. The workspace is a platform with apps installed on it: Drive, the
 * editors, and apps without files of their own, as a meeting room or a mailbox would be. Each app describes
 * itself in a manifest. The launcher, the addresses, the New menu and the file lists are built from the
 * manifests and name no app themselves, so adding an app is the `client` folder of a module, which says in its
 * package.json that it is there (scripts/modules.mjs).
 *
 * An app, and a kind of file, may register a part for phones beside the desktop one (`mobile`), as Univer's
 * products register a mobile interface (formFactor.ts). Where there is none, a phone gets the desktop part.
 *
 * A manifest is loaded with the first page, so it stays small: names, colors and components. A component
 * that is heavy, as an editor is, is wrapped in `lazy` by the app and loads when it is first shown.
 */

/**
 * What the page that opens a file is given. `back` is the address of the list the person came from; `returnTo`, the
 * page of another app it was opened from, such as a Chat thread, when the address names one (CHAT-043).
 */
export interface FileViewProps { file: WorkspaceFile; files: WorkspaceFile[]; back: string; returnTo?: ReturnTarget }
/** The message that names the way back to the page a file was opened from. */
export const returnLabel = (target: ReturnTarget) => target.label === "thread" ? "workspace.backToThread"
  : target.label === "conversation" ? "workspace.backToConversation" : target.label === "site" ? "workspace.backToSite" : "workspace.back";

/** What an app's own page is given. `route` is the address after `#`. */
/** A schedule can be displayed inline or opened on a single draft or occurrence. */
export interface ScheduleSurfaceProps {
  scope: string;
  date: string;
  writable: boolean;
  people: { id: string; name: string }[];
  itemIds: ReadonlySet<string>;
  eventIds: ReadonlySet<string>;
  calendarIds: ReadonlySet<string>;
  featured: ReadonlySet<string>;
  toggleFeatured?(event: string): void;
  request?: { kind: "create"; title: string; meeting: boolean } | { kind: "open"; event: string; occurrence?: string };
  openItem(id: string): void;
  onDateChange?(date: string): void;
  onChanged(created?: string): void;
  onClose(): void;
}

export interface AppPageProps { app: AppManifest; route: string; files: WorkspaceFile[] }

/** A page hosted inside another app's surface. Internal links stay under base, without the leading hash. */
export interface EmbeddedPageProps { base: string; route: string }

/** The host supplies its own submission action while Approvals owns the form and route preview. */
export interface ApprovalFormProps {
  templates: ApprovalTemplateView[];
  initialTitle?: string;
  onClose(): void;
  onSubmit(input: {
    templateId: string; title?: string; formValues: Record<string, unknown>; copyToUserIds: string[];
  }): Promise<void>;
  supplement?(input: {
    schema: ApprovalFormSchema; values: Record<string, unknown>; onChange(values: Record<string, unknown>): void; disabled: boolean;
  }): ReactNode;
  testIds?: { dialog: string; template: string; submit: string };
}

/** Props passed to a module's lazy-loaded step inside Track B Personal Onboarding (`#/onboarding`, `#/welcome/:id`). */
export interface PersonalOnboardingStepProps {
  modelReady?: boolean;
  showHeader?: boolean;
  onComplete?: () => void | Promise<void>;
  onLater?: () => void | Promise<void>;
  primaryLabel?: string;
}

/** A module can identify the actor in a readable approval, using its own live name and mark. */
export interface RequestIdentityProps {
  request: WorkspaceRequest;
  children: (request: WorkspaceRequest, identity?: ReactNode) => ReactNode;
}

/** What a kind of file registers for phones. Each part is optional and stands in for the desktop one. */
export interface MobileKind {
  /** An editor module made for phones. Without it the desktop module opens, told the form factor in `mount`. */
  editor?: () => Promise<EditorModule>;
  View?: ComponentType<FileViewProps>;
  /** The parts for phones (formFactor.ts). */
  mobile?: MobileKind;
}

/** What an app's side panel is given: how to close it, and the app whose page is open beside it. */
/** A host keeps its draft while the person manages accounts or leaves to authorize a connection. */
export interface ConnectionManagerProps {
  returnTo: string;
  beforeAuthorize(): void;
  onChanged(): void;
  onClose(): void;
}

export interface AppPanelProps { onClose(): void; current: string }

/** What an app registers for phones: a page of its own in place of `Page`. */
export interface MobileApp {
  Page?: ComponentType<AppPageProps>;
}

/** A ready-made starting point for a new file. The kind's editor knows how to fill a file from its `id`. */
export interface KindTemplate { id: string; name: string; subtitle: string }

/** What a list knows about a file when it draws a small picture of it without opening it. */
export interface MiniatureProps { kind: Kind; templateId?: string; preview?: string }

/** Loaded by the file provider when a caller needs a specific revision, without opening an editor. */
export interface FileRevisions {
  current(fileId: string, signal: AbortSignal): Promise<number | undefined>;
  history(fileId: string, signal: AbortSignal): Promise<number[]>;
  href(fileId: string, revision: number): string;
  Comparison?: ComponentType<{
    fileId: string;
    kind: string;
    left: number;
    right: number;
    /** An attributed edit compares an exact pair. Do not offer other targets or imply either side is current. */
    fixedLabels?: { left: string; right: string };
    leftSnapshot?: { fileId: string; kind: string; nativeRevision: number; snapshot: unknown };
    onClose(): void;
  }>;
}

export interface FileKind {
  /** Stored with every file of the kind, so it never changes once files exist. */
  id: Kind;
  /** One file, several files, and the name of a new one: "Document", "Documents", "Untitled document". */
  label: string;
  plural: string;
  title: string;
  color: string;
  icon: IconComponent;
  /**
   * What opens a file of this kind: one of the two. `editor` loads a module for the platform's editor shell,
   * which gives the file its title bar, menus, toolbar and saving (platform/client-core/src/editor/session.ts). `View` is
   * a whole page of the app's own, for a kind that is shown rather than edited.
   */
  editor?: () => Promise<EditorModule>;
  View?: ComponentType<FileViewProps>;
  /** The parts for phones (formFactor.ts). */
  mobile?: MobileKind;
  /** Capabilities the editor reads only when mounted. A change reopens it after flushing the old session. */
  mountCapabilities?: (keyof FileCapabilities)[];
  /** False for a kind that people do not start from nothing, as an upload. */
  creatable?: boolean;
  /** Optional module-owned creator when creating a file of this kind needs extra server state (e.g. Forms + bound smart table). */
  create?: (options: { parentId: string | null; name: string; templateId?: string }) => Promise<WorkspaceFile>;
  /**
   * The proportions of the kind's pictures in lists: a portrait `page` (the default), a landscape `sheet`,
   * or a 16:9 `slide`.
   */
  frame?: "page" | "sheet" | "slide";
  /** Whether a picture sits inside margins like a printed sheet, rather than filling its frame. */
  margins?: boolean;
  revisions?: () => Promise<FileRevisions>;
  /** Draws a file or a template small, from what the catalog knows. Lists show the icon for a kind without one. */
  Miniature?: ComponentType<MiniatureProps>;
  /** A thumbnail supplied by the owner of a versioned file, with its kind miniature as fallback. */
  SavedCover?: ComponentType<{ file: WorkspaceFile; children: ReactNode }>;
  /**
   * How the workspace server draws a cover from the saved content: `unit` is the document type its renderer is
   * asked for. `whole` shows the picture entire instead of filling the frame's width from the top, and
   * `ownBackground` continues the picture's edge color around it.
   */
  cover?: { unit: CoverUnit; whole?: boolean; ownBackground?: boolean };
  templates?: KindTemplate[];
  /** Extensions of uploaded files that the kind's editor can open by converting them. */
  converts?: string[];
  /**
   * Asked before an upload becomes a file of this kind, when a person chooses to edit it: refuses one the editor could
   * not open, with a message for the person, so that no file is left that opens in nothing; or makes the file itself,
   * where only the server can convert the upload. Answers nothing when Drive's own conversion does.
   */
  fromUpload?: (upload: WorkspaceFile, name: string) => Promise<WorkspaceFile | undefined>;
  /**
   * The file as a picture, for a kind whose files are one, as an image file is: its result as it is now, in pixels,
   * read under the person's own access. Pickers and editors that place pictures ask for it (pictures.ts).
   */
  picture?: (file: WorkspaceFile) => Promise<Blob | undefined>;
  /** The ones among them that become a file of this kind as they arrive, when the person asks for that. */
  convertsOnUpload?: string[];
}

/** What an app's side panel is given: its app, how to close it, and optional full-window expansion controls. */
export interface SidePanelProps {
  app: AppManifest;
  close: () => void;
  expanded?: boolean;
  toggleExpand?: () => void;
}

/** A personalized app supplies its current identity to the surfaces where it appears. */
export interface AppIdentity { id: string; name: string; active: boolean }
export interface IdentityProps { children(identity: AppIdentity | undefined): ReactNode }
export const StaticIdentity = ({ children }: IdentityProps) => children(undefined);
export interface AppMarkProps {
  size: number;
  state?: "idle" | "thinking" | "working" | "waiting" | "blocked" | "done";
  /** The mark is in a scrollable menu, where resting artwork can stay still until hover. */
  menu?: boolean;
}

/**
 * A panel an app opens on the right of every page, from a button in each app's header, as Gemini's side panel opens
 * in Google Workspace (docs/ui/copilot.md). One panel is open at a time; the page narrows beside it.
 */
export interface SidePanel {
  /** The button's label and the panel's name. English, translated under `<namespace>.app.<app>.panel`. */
  label: string;
  icon: ComponentType<AppMarkProps>;
  Identity?: ComponentType<IdentityProps>;
  /** Message for the button when the app supplies a personal name. */
  namedLabel?: string;
  /** Whether the panel button appears pinned in the top-right header by default (true unless false). */
  defaultPinned?: boolean;
  /** Optional full-page route for this panel (e.g. `#/calendar/tasks`), offered in the Apps menu. */
  route?: string;
  /** Heavy, so wrapped in `lazy` by the app: it loads when first opened. */
  Panel: ComponentType<SidePanelProps>;
}

/** Apps contribute sources and load their own actions only when a card is displayed. */
export interface NotificationFeed {
  sources: readonly NotificationSource[];
  Actions?: ComponentType<{ entry: NotificationView; onRead(): void }>;
}

export interface NotificationStreamProps {
  title: string;
  appId?: string;
  since?: number;
  historyApp?: string;
  emptyHistory?: ReactNode;
  /** Personal history owned by the host can outlive delivery records. */
  mentions?: (before?: number) => Promise<{ rows: { id: string; at: number; unread: boolean; content: ReactNode }[]; next?: number }>;
}

export interface AppManifest {
  notificationFeed?: NotificationFeed;
  NotificationStream?: ComponentType<NotificationStreamProps>;
  /** The first part of the app's addresses: `#/<id>` and everything under it. */
  id: string;
  /**
   * The names in a manifest are English. They are translated under ids in the namespace of the app's messages
   * (the app's id unless `messages` names another): `<namespace>.app.<app>.name`, `<namespace>.kind.<kind>.label`,
   * `.plural` and `.title`, and `<namespace>.template.<kind>.<template>.name` and `.subtitle`; menu labels under
   * `<namespace>.menu.<entry>`.
   */
  name: string;
  /** The namespace of the app's messages, when several apps of one module share it. */
  messages?: string;
  color: string;
  icon: IconComponent;
  /** An app with a mark of its own draws it here; the others get a tile in their color with the icon on it. */
  Mark?: ComponentType<AppMarkProps>;
  Identity?: ComponentType<IdentityProps>;
  /** A translated action label around the person's chosen name, such as "Ask {name}". */
  namedLabel?: string;
  /** The page at the app's addresses. */
  Page: ComponentType<AppPageProps>;
  Schedule?: ComponentType<ScheduleSurfaceProps>;
  /** Lazy content views offered without the app's own product bar or navigation. */
  embeddedPages?: Readonly<Record<string, ComponentType<EmbeddedPageProps>>>;
  /** The same lazy request form used by the approval center, including its validation and route preview. */
  approvalForm?: ComponentType<ApprovalFormProps>;
  /** A lazy navigation rail a pack may keep beside a related app's own sidebar. */
  companionRail?: ComponentType;
  /** App-owned recent entries for a navigation flyout, loaded only while open. */
  recentShortcuts?: ComponentType;
  /** The optional account settings dialog an app can embed in a conversation. */
  connectionManager?: ComponentType<ConnectionManagerProps>;
  /** A recorder that other apps can place in their composers. Retrying the same reviewed clip keeps its send id. */
  voiceRecorder?: ComponentType<{
    maxSeconds: number;
    onSend(clip: { audio: string; mediaType: string }, id: string): Promise<void>;
  }>;
  /** Place a private suggestion in this person's local, unsent Chat composer. Returns its route if saved. */
  prepareChatDraft?(input: { workspace: string; user: string; conversation: string; thread?: string; text: string; revision: string }): Promise<string | undefined>;
  /** Let another surface choose a destination using the installed conversation picker. */
  conversationPicker?: ComponentType<{ onClose(): void; onFound(conversation: string): void }>;
  /** Draws a supplied agent identity with the workspace's avatar engine. */
  AgentFace?: ComponentType<{ face: AgentFace; seed: string; label: string; size: number; state?: FaceState; still?: boolean }>;
  /** The identity editor owns presentation only. Each host authorizes and saves its own changes. */
  AgentIdentityFields?: ComponentType<{
    seed: string; label: string; name: string; face: AgentFace; first: AgentFace;
    disabled?: boolean; still?: boolean; thinking?: boolean; children?: ReactNode;
    onName(name: string): void; onFace(face: AgentFace): void;
  }>;
  /** An entry the app offers on the company home to the current member. */
  companyHome?: ComponentType;
  /** A separate address for people outside the workspace. The page receives only its route and calls public APIs itself. */
  publicPage?: { path: string; Page: ComponentType<{ route: string }> };
  /**
   * How many things wait for the person in the app, shown on its tile in the launcher, as Google's counts unread
   * conversations of Chat (CHAT-031): asked each time the launcher opens. It loads what it needs itself, so the
   * manifest stays small.
   */
  count?: () => Promise<number>;
  /** Preferred group for an offered app. Each interface pack controls placement. */
  launcherGroup?: "communication" | "files" | "workspace" | "more" | "footer";
  /** Opened from the account menu when available, in place of a tile in the launcher. */
  account?: (workspace?: { role?: string }) => boolean;
  /** Hidden from the account menu and launcher when the organization has no configured AI model (BP70 / Part P.3). */
  requiresModel?: boolean;
  /** Hidden from the launcher and direct routes when this workspace Feature Suite is disabled (BP93). */
  requiresSuite?: FeatureSuiteId;
  /**
   * A control the app keeps in every product's header, before the launcher, as the bell of notifications is. It is
   * shown with the first page, so the app wraps it in `lazy` and it draws nothing until it knows it has something.
   */
  header?: ComponentType;
  /** An authenticated contribution that stays mounted when the member switches apps or files. */
  sessionOverlay?: ComponentType;
  /** The parts for phones (formFactor.ts). */
  mobile?: MobileApp;
  /** Lazy panel opened beside the current page from a named header button. */
  panel?: ComponentType<AppPanelProps>;
  /** Hosts that offer the quick panel. Omit to offer it in every participating header. */
  panelHosts?: readonly string[];
  /**
   * Whether the launcher offers the app to this person, for an app that is there for some and not for others, as an
   * organization's company home is for its audience: asked each time the launcher opens, and the tile stays away
   * until it answers yes. It loads what it needs itself. The app's address answers either way.
   */
  offered?: () => Promise<boolean>;
  /**
   * Where a person starts when they arrive at the workspace's address without naming a page, as they do after signing
   * in: an address of the app, or nothing to leave them where they start otherwise. Asked once as the page loads; the
   * first app in the launcher's order that names an address has it. It loads what it needs itself.
   */
  landing?: () => Promise<string | undefined>;
  /** A module’s introduction to a newly joined member, loaded only on their short welcome. */
  memberWelcome?: ComponentType;
  /** Optional steps contributed to Track B Personal Onboarding (`#/onboarding`, `#/welcome/:id`), wrapped in `lazy`. */
  personalOnboarding?: {
    AgentStep?: ComponentType<PersonalOnboardingStepProps>;
    SkillsStep?: ComponentType<PersonalOnboardingStepProps>;
  };
  requestIdentity?: (request: WorkspaceRequest) => ComponentType<RequestIdentityProps> | undefined;
  /**
   * The organization's brand, when this app is where it is kept (brand.ts): its name, marks, color, font, shape and
   * links, which the frame writes over the interface pack for every app. Asked once who is signed in is known, and
   * again after the events it names; the first app in the launcher's order that has one is asked.
   */
  brand?: BrandSource;
  /** The home app also answers every address that no app claims. One app is the home app. */
  home?: boolean;
  /** Whether this app may be chosen as a workspace start page in Admin › Account › Start page and Settings › General (HOME-003). */
  startPage?: boolean;
  /**
   * What the app adds where a file's address opens nothing for this person, because the file is gone or was not shared
   * with them: Drive offers to ask for access there (AGP-033). Shown on a workspace server only; the first app in the
   * launcher's order that has one is shown. It loads what it needs itself.
   */
  unavailableFile?: ComponentType<{ id: string }>;
  /** What an address of the app shows, for the browser tab: "Recent" in "Recent - Drive". */
  title?: (route: string, files: WorkspaceFile[], t: (id: string) => string) => string | undefined;
  /** The kinds of file this app makes and opens. */
  kinds?: FileKind[];
  /**
   * An app for callers the server lets do one more thing, such as Admin for those who administer the workspace
   * (`admin`). The launcher shows it only to them; the server refuses the others whatever the page shows.
   */
  scope?: Scope;
  /**
   * `planned`: the app's place in the workspace is made and its plan written, and it is not built yet. The launcher
   * shows it greyed, as Google's shows an app that is not available, and its page (`PlannedApp`) says what it will
   * do: `description`, in English, translated under `<namespace>.app.<id>.description`.
   */
  state?: "planned";
  description?: string;
  /**
   * The server module the app is a service of, when it is not the app's id: the Office editors are `office`'s. An
   * organization that turned it off has the app left out of the launcher, and its pages say so.
   */
  service?: string;
  /** A side panel the app opens beside every page, from a button in the headers. */
  sidePanel?: SidePanel;
  /** Workspace link patterns and resource types this app declares for composers and link cards (LK0; CHAT-129). */
  resourceLinks?: readonly ResourceLinkDeclaration[];
}

let installed: AppManifest[] = [];
const kinds = new Map<Kind, { kind: FileKind; app: AppManifest }>();

/** Sets the apps of this workspace, in the order the launcher shows them. Called once, before the first page. */
export function install(apps: AppManifest[]) {
  installed = apps;
  kinds.clear();
  resetResourceLinks();
  for (const app of apps) {
    for (const declaration of app.resourceLinks ?? []) registerResourceLinks(declaration);
    for (const kind of app.kinds ?? []) {
      if (kinds.has(kind.id) || isContainer(kind.id)) throw new Error(`Two apps declare the file kind "${kind.id}".`);
      kinds.set(kind.id, { kind, app });
    }
  }
  if (apps.filter((app) => app.home).length !== 1) throw new Error("Exactly one app is the home app.");
}

export const apps = () => installed;
/** Public links have their own page and never inherit a signed-in person's workspace data. */
export function publicPageFor(route: string) {
  const path = route.split("/", 2)[1] ?? "";
  return installed.find(app => app.publicPage?.path === path)?.publicPage?.Page;
}
/** Whether the organization turned the app's service off, by what the session says. */
export const turnedOff = (app: AppManifest, off: readonly string[] | undefined) => Boolean(off?.includes(app.service ?? app.id));
/** Resolve both hosts and contributions from the same installed services, including aliases such as Tasks. */
export function notificationStream(off?: readonly string[]) {
  return installed.find(app => app.NotificationStream && app.state !== "planned" && !turnedOff(app, off))?.NotificationStream;
}

export function notificationFeeds(off?: readonly string[]) {
  if (!notificationStream(off)) return [];
  return installed.flatMap(app => {
    if (!app.notificationFeed || app.state === "planned" || turnedOff(app, off)) return [];
    const sources = app.notificationFeed.sources.filter(source => !off?.includes(source.app));
    return sources.length ? [{ ...app, notificationFeed: { ...app.notificationFeed, sources } }] : [];
  });
}

export const appById = (id: string) => installed.find((app) => app.id === id);
export const homeApp = () => installed.find((app) => app.home)!;
/** Installed, built, enabled apps declaring `startPage: true` (`HOME-003`), in launcher order. */
export function startPageApps(off?: readonly string[]): AppManifest[] {
  return installed.filter((app) => app.startPage === true && app.state !== "planned" && !turnedOff(app, off));
}
export const unavailableFileOf = () => installed.find((app) => app.unavailableFile && app.state !== "planned")?.unavailableFile;

/** Personal onboarding steps registered by enabled installed apps (e.g., Copilot's agent & work/skills steps). */
export function personalOnboardingSteps(servicesOff?: readonly string[]): {
  AgentStep?: ComponentType<PersonalOnboardingStepProps>;
  SkillsStep?: ComponentType<PersonalOnboardingStepProps>;
} {
  let AgentStep: ComponentType<PersonalOnboardingStepProps> | undefined;
  let SkillsStep: ComponentType<PersonalOnboardingStepProps> | undefined;
  for (const app of installed) {
    if (!app.personalOnboarding || app.state === "planned" || turnedOff(app, servicesOff)) continue;
    AgentStep ??= app.personalOnboarding.AgentStep;
    SkillsStep ??= app.personalOnboarding.SkillsStep;
  }
  return { AgentStep, SkillsStep };
}

/** How long the page waits for an app to say where a person starts, before it shows where they start otherwise. */
const LANDING_WAIT = 3000;
/**
 * The address a person starts on when arriving at the workspace root (`""` or `#/`):
 * 1. Consults the workspace start page policy capability (HOME-001 to HOME-004).
 * 2. Falls back to `AppManifest.landing` (such as Company home) if the server does not answer in time.
 * An app or call that fails or takes too long has no say: nobody waits on it to see their workspace.
 */
export async function landingAddress(
  off: readonly string[] | undefined,
  options?: { bareRoot?: boolean; packDefault?: string },
): Promise<string | undefined> {
  const latePolicy = new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), LANDING_WAIT); });
  const resolved = await Promise.race([
    callCapability<{ startPage?: string; address?: string; organizationDefault?: string; personalChoice?: string | null; reason?: string }>("workspace.startpage.get", {}).catch(() => undefined),
    latePolicy,
  ]);
  const packFallback = (): string | undefined => {
    if (!options?.bareRoot || !options.packDefault) return undefined;
    const targetApp = appById(options.packDefault);
    if (!targetApp || targetApp.state === "planned" || turnedOff(targetApp, off) || targetApp.home) return undefined;
    return `#/${targetApp.id}`;
  };
  if (resolved?.address) {
    if (resolved.address === "#/" || resolved.address === "") {
      const explicitChoice = Boolean(resolved.organizationDefault || resolved.personalChoice || (resolved.reason && resolved.reason !== "organization"));
      return explicitChoice ? undefined : packFallback();
    }
    const targetId = resolved.address.replace(/^#\/?/, "").split("/")[0];
    const targetApp = appById(targetId);
    if (targetApp && targetApp.state !== "planned" && !turnedOff(targetApp, off)) return resolved.address;
    return undefined;
  }
  for (const app of installed) {
    if (!app.landing || app.state === "planned" || turnedOff(app, off)) continue;
    const late = new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), LANDING_WAIT); });
    const address = await Promise.race([app.landing().catch(() => undefined), late]);
    if (address?.startsWith(`#/${app.id}`)) return address;
  }
  return packFallback();
}
/** Where the organization's brand is read from: the first installed app that keeps one. */
export const brandSource = (): BrandSource | undefined => installed.find((app) => app.brand && app.state !== "planned")?.brand;
/** Every kind an app declares, in launcher order. */
export const fileKinds = () => [...kinds.values()].map((entry) => entry.kind);
export const kindById = (id: Kind) => kinds.get(id)?.kind;
export const appOfKind = (id: Kind) => kinds.get(id)?.app;
/** The app an id names: its own id, or the id of a kind of file it makes. */
export const appFor = (id: string) => appById(id) ?? appOfKind(id);

/** The namespace an app's names and menus are translated in. */
export const messagesOf = (app: AppManifest) => app.messages ?? app.id;

/** The label of an app's side panel in `locale`. */
export const panelLabel = (app: AppManifest, locale?: Locale) => translateText(`${messagesOf(app)}.app.${app.id}.panel`, app.sidePanel?.label ?? app.name, locale);

/** An app's name in `locale`. */
export const appName = (app: AppManifest, locale?: Locale) => translateText(`${messagesOf(app)}.app.${app.id}.name`, app.name, locale);

export function appIdentityName(app: AppManifest, identity: AppIdentity) {
  return app.namedLabel ? translate(app.namedLabel, undefined, { name: identity.name }) : identity.name;
}

/** A template's name or subtitle in `locale`. */
export function templateText(kind: Kind, template: KindTemplate, field: "name" | "subtitle", locale?: Locale) {
  const app = appOfKind(kind);
  return app ? translateText(`${messagesOf(app)}.template.${kind}.${template.id}.${field}`, template[field], locale) : template[field];
}

/**
 * The names and the color of any kind, in `locale`: a folder, a project, a kind an app declares, or one nothing
 * knows, as a file whose app is no longer installed still shows in the lists.
 */
export function describe(kind: Kind, locale?: Locale): { label: string; plural: string; title: string; color: string } {
  const field = (name: "label" | "plural" | "title") => {
    if (isContainer(kind)) return translate(`workspace.kind.${kind}.${name}`, locale);
    const entry = kinds.get(kind);
    return entry ? translateText(`${messagesOf(entry.app)}.kind.${kind}.${name}`, entry.kind[name], locale) : translate(`workspace.kind.unknown.${name}`, locale);
  };
  const color = isContainer(kind) ? containers[kind as keyof typeof containers].color : kindById(kind)?.color ?? "#5f6368";
  return { label: field("label"), plural: field("plural"), title: field("title"), color };
}

/** The page an app shows on this form factor: its mobile page on a phone when it has one. */
export const pageFor = (app: AppManifest, form: FormFactor) => (form === "mobile" && app.mobile?.Page) || app.Page;

/** What opens a file of this kind on this form factor: a view of its own, or undefined for the editor shell. */
export const viewFor = (kind: FileKind, form: FormFactor) => (form === "mobile" && kind.mobile?.View) || kind.View;

/** The editor module that opens a file of this kind on this form factor. */
export const editorFor = (kind: FileKind, form: FormFactor) => (form === "mobile" && kind.mobile?.editor) || kind.editor;
