import type { CSSProperties, ReactNode, Ref } from "react";
import type { AppManifest } from "../apps";

/*
 * The frames' places (U2, docs/design/interface.md, section 6; U6, docs/design/interface-packs.md, section 4.2).
 * A frame is a layout with named places: the platform fills them, the frame decides where they stand. A frame is given
 * what to draw and never the engine: the editor's node arrives as a place like any other, already made, and the frame
 * only puts it somewhere. An empty place is `undefined` or `false`, and a frame draws nothing for it.
 */

/** Which shell mode a page runs in (AC15). */
export type PageMode = "workspace" | "file" | "immersive" | "outside";

/** Extra contextual help entry a page offers beside the workspace Help Centre link (e.g. Drive's Quick guide). */
export interface PageHelpExtras {
  label: string;
  action: string;
  open(): void;
}

/** Optional status indicator rendered over the person's avatar in the account trigger (e.g. Chat quiet hours). */
export interface PageAccountStatus {
  icon: ReactNode;
  label: string;
}

/** Optional page-bar hints used by inline-bar frames (such as Google) to preserve exact per-app bar geometry. */
export interface PageChromeOptions {
  /** Set `false` when the page draws its own inner header (e.g. file editors, HomeFrame, RequestsPage). */
  bar?: boolean;
  /** Semantic class name on the inline top bar when the frame draws one (e.g. `"dr-bar"`, `"ch-bar"`, `"ph-bar ml-bar"`). */
  barClassName?: string;
  barStartClassName?: string;
  barEndClassName?: string;
  logoClassName?: string;
  logoHref?: string;
  logoLabel?: string;
  logoText?: ReactNode;
  /** Whether to show the language quick switcher in the inline bar (default true for standard bars). */
  language?: boolean;
  /** Where per-app overlay panels (`AppPanels`) sit in an inline bar (`"before"` launcher, `"inside"` beforeLauncher, or `"none"`). */
  appPanels?: "before" | "inside" | "none";
  /** Whether to show the apps launcher in the inline bar (default true). */
  launcher?: boolean;
  /** Whether to show the account menu in the inline bar (default true). */
  account?: boolean;
  /** Optional wrapper class around `sidebar` + `children` in inline-bar frames when needed (e.g. `"ch-body"`, `"ml-body"`). */
  bodyClassName?: string;
  /** Optional element tag for the outer page container (`"div"` default or `"main"`). */
  as?: "div" | "main";
  /** Optional variant on the standard bar (e.g. `"branded"`). */
  variant?: string;
}

/**
 * The persistent outer workspace shell mounted once above routes (`WorkspacePage` in workspace.tsx).
 * It never unmounts across route switches so persistent rails, top bars, and side panels (`PanelHost`) keep live state.
 */
export interface AppShellProps {
  /** Active shell mode reported by the current route (`workspace`, `file`, or `immersive`). */
  mode: Exclude<PageMode, "outside">;
  /** The active app id, if known. */
  currentAppId?: string;
  /** Organization-wide banner above everything else (e.g. EmergencyStopBanner). */
  banner?: ReactNode;
  /** Global workspace side-panel trigger buttons (e.g. Copilot). */
  panels?: ReactNode;
  /** App-contributed header status widgets (e.g. notifications/sync). */
  status?: ReactNode;
  /** Workspace Help trigger (automatically merges any active page's `helpExtras`). */
  help?: ReactNode;
  /** Workspace apps launcher trigger. */
  apps?: ReactNode;
  /** Personal appearance (theme / palette) switcher place. */
  theme?: ReactNode;
  /** Account menu trigger (automatically merges any active page's `accountStatus` and `accountItems`). */
  account?: ReactNode;
  /** Global persistent side panel (`PanelHost`, e.g. Copilot). */
  aside?: ReactNode;
  /** Global overlays (`AttentionHost`, `FeedbackHost`, `TooltipHost`). */
  overlays?: ReactNode;
  /** The active route's page (`<PageSurface>`). */
  children: ReactNode;
}

/**
 * Declarative page regions inside a route (`PageSurface.tsx`). Each app declares its semantic regions once; the
 * installed interface pack decides where each region sits (inline top bar in Google, split 40px topBar + 70px rail
 * + aligned 49px sidebar/sheet in Slack).
 */
export interface PageSurfaceProps {
  /** Required shell mode for this page (AC15). */
  mode: PageMode;
  /** The app manifest owning this page. */
  app?: AppManifest;
  /** Optional page title for frames that render a content/sidebar header. */
  title?: ReactNode;
  /** Optional organization brand override (e.g. Company Home). */
  brand?: { name: string; logo?: string | null };
  /** Outer container class name for the page's CSS scope. */
  className?: string;
  /** Optional ref attached to the page's root element. */
  rootRef?: Ref<HTMLDivElement>;
  /** Optional inline styles on the page's root element. */
  style?: CSSProperties;
  /** Leading bar control (drawer toggle or back button). */
  barLeading?: ReactNode;
  /** Page search control (in-bar in Google; lifted to the persistent topBar in Slack). */
  barSearch?: ReactNode;
  /** Page navigation controls (e.g. Calendar date/view controls, Company nav links, Meet code form). */
  barNavigation?: ReactNode;
  /** Page-specific bar actions (e.g. Drive/Chat/Mail settings, Mail AI toggle, Meet New Meeting). */
  barActions?: ReactNode;
  /** Extra bar control placed after the launcher in inline bars (e.g. Mail's MailboxMenu). */
  barAfterLauncher?: ReactNode;
  /** Extra contextual help entry beside the workspace Help Centre link. */
  helpExtras?: PageHelpExtras;
  /** Status badge overlaid on the account avatar. */
  accountStatus?: PageAccountStatus;
  /** Page-specific items added inside the Account panel (e.g. Chat quiet hours). */
  accountItems?: ReactNode;
  /** Whether the account trigger shows the organization mark (defaults to `!brand`). */
  accountOrganization?: boolean;
  /** Optional header drawn at the top of the page's sidebar (e.g. workspace/app title + compose button). */
  sidebarHeader?: ReactNode;
  /** Compact primary creation action rendered beside the sidebar title in header-action frames (e.g. Slack's `+` / compose). */
  sidebarAction?: ReactNode;
  /** The page's left navigation or list sidebar (`undefined` for no-sidebar full-width pages like Notifications). */
  sidebar?: ReactNode;
  /** Preferred sidebar track width (`"wide"` for master-detail list views such as DMs/Mail). */
  sidebarWidth?: "default" | "wide";
  /** Optional page-local right pane (separate from the workspace-global `PanelHost`). */
  aside?: ReactNode;
  /** Extra sibling overlays rendered alongside the page (e.g. mobile drawer modal, scrim, FAB). */
  overlays?: ReactNode;
  /** Inline-bar rendering hints for frames that place the bar inside the page. */
  chrome?: PageChromeOptions;
  /** Main page content. */
  children: ReactNode;
}

/** The bar across the top of an app's page: the product, its search or the page's navigation, and the account. */
export interface ShellBarFrameProps {
  /** A variant the frame may style, such as `branded` for a page that is the organization's own. */
  variant?: string;
  /** Before the mark: the button that opens the page's drawer, where the page has one. */
  drawer?: ReactNode;
  /** The product's or the organization's mark and name, which lead to the app's home. */
  mark: ReactNode;
  /** The search box. */
  search?: ReactNode;
  /** The page's own navigation, which a frame draws where a product has its search. Wins over `search`. */
  navigation?: ReactNode;
  /** The switch to the other interface language. */
  language?: ReactNode;
  /** The buttons of the side panels apps contribute. */
  panels?: ReactNode;
  /** The apps launcher, with the controls apps put before it. */
  launcher?: ReactNode;
  account?: ReactNode;
}

/** The home page of an app that makes files: where one is started from a template and recent ones are found again. */
export interface HomeFrameProps {
  /** Variants the frame may style: the proportions of the kind's pictures (`ph-frame-page`) and its margins. */
  variants: string[];
  style?: CSSProperties;
  /** The bar (a `ShellBarFrame`). */
  bar: ReactNode;
  /** The drawer of the apps and settings, with its scrim; on a phone, the modal drawer. */
  navigation: ReactNode;
  /** The templates to start from; absent while searching or hidden. */
  templates?: ReactNode;
  /** The recent files, or the search's results. */
  recent: ReactNode;
  /** The button that makes a new file where the templates are not shown. */
  create?: ReactNode;
  /** Notices and dialogs, over everything else. */
  overlays?: ReactNode;
}

/** The frame around an open file. */
export interface EditorFrameProps {
  /** The node full screen shows; the frame's outermost element. */
  root: Ref<HTMLElement>;
  /** The kind of file open, which a frame may style. */
  kind: string;
  /** Whether the editor draws its own controls on a phone and the frame keeps one row (formFactor.ts). */
  phone: boolean;
  /** "Hide the menus": the title and the menu bar go, the toolbar stays. */
  menusHidden: boolean;
  /** Printing is not allowed: a frame hides the page from print. */
  printRestricted: boolean;
  /** The product's mark, which leads to its home. */
  home: ReactNode;
  /** The file's name, as a field when it may be renamed. */
  name: ReactNode;
  /** What is done to the file from beside its name: star it, move it. */
  fileActions: ReactNode;
  /** That the person may only view or comment. */
  access?: ReactNode;
  /** The way back to the page the file was opened from. */
  back?: ReactNode;
  /** Whether what was done is saved. */
  saveState?: ReactNode;
  /** The menu bar. */
  menus?: ReactNode;
  /** The prominent actions: the phone's menu, version history, comments, the product's own actions, Share. */
  actions: ReactNode;
  /** The buttons of the side panels apps contribute. */
  panels: ReactNode;
  account: ReactNode;
  /** The editing toolbar. */
  toolbar?: ReactNode;
  /** An action that failed. */
  error?: ReactNode;
  /** That the editor is opening, or why it could not. */
  status?: ReactNode;
  /** The node the editor is mounted into. */
  canvas: ReactNode;
  /** What stands over the editor: a lost access, a notice, the dialogs. */
  overlays?: ReactNode;
}
