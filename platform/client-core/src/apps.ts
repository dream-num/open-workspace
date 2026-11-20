import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import type { CoverUnit, Scope } from "@open-workspace/core/api";
import type { EditorModule } from "./editor/session";
import { translate, translateText, type Locale } from "./i18n";
import { containers, isContainer, type Kind, type WorkspaceFile } from "./model";

/*
 * Apps and the kinds of file they make. The workspace is a platform with apps installed on it: Drive, the
 * editors, and apps without files of their own, as a meeting room or a mailbox would be. Each app describes
 * itself in a manifest. The launcher, the addresses, the New menu and the file lists are built from the
 * manifests and name no app themselves, so adding an app is the `client` folder of a module and a line in
 * `apps/web/src/apps/index.ts`, the one place that lists what is installed.
 *
 * A manifest is loaded with the first page, so it stays small: names, colors and components. A component
 * that is heavy, as an editor is, is wrapped in `lazy` by the app and loads when it is first shown.
 */

/** What the page that opens a file is given. `back` is the address of the list the person came from. */
export interface FileViewProps { file: WorkspaceFile; files: WorkspaceFile[]; back: string }

/** What an app's own page is given. `route` is the address after `#`. */
export interface AppPageProps { app: AppManifest; route: string; files: WorkspaceFile[] }

/** A ready-made starting point for a new file. The kind's editor knows how to fill a file from its `id`. */
export interface KindTemplate { id: string; name: string; subtitle: string }

/** What a list knows about a file when it draws a small picture of it without opening it. */
export interface MiniatureProps { kind: Kind; templateId?: string; preview?: string }

export interface FileKind {
  /** Stored with every file of the kind, so it never changes once files exist. */
  id: Kind;
  /** One file, several files, and the name of a new one: "Document", "Documents", "Untitled document". */
  label: string;
  plural: string;
  title: string;
  color: string;
  icon: LucideIcon;
  /**
   * What opens a file of this kind: one of the two. `editor` loads a module for the platform's editor shell,
   * which gives the file its title bar, menus, toolbar and saving (platform/client-core/src/editor/session.ts). `View` is
   * a whole page of the app's own, for a kind that is shown rather than edited.
   */
  editor?: () => Promise<EditorModule>;
  View?: ComponentType<FileViewProps>;
  /** False for a kind that people do not start from nothing, as an upload. */
  creatable?: boolean;
  /**
   * The proportions of the kind's pictures in lists: a portrait `page` (the default), a landscape `sheet`,
   * or a 16:9 `slide`.
   */
  frame?: "page" | "sheet" | "slide";
  /** Whether a picture sits inside margins like a printed sheet, rather than filling its frame. */
  margins?: boolean;
  /** Draws a file or a template small, from what the catalog knows. Lists show the icon for a kind without one. */
  Miniature?: ComponentType<MiniatureProps>;
  /**
   * How the workspace server draws a cover from the saved content: `unit` is the document type its renderer is
   * asked for. `whole` shows the picture entire instead of filling the frame's width from the top, and
   * `ownBackground` continues the picture's edge color around it.
   */
  cover?: { unit: CoverUnit; whole?: boolean; ownBackground?: boolean };
  templates?: KindTemplate[];
  /** Extensions of uploaded files that the kind's editor can open by converting them. */
  converts?: string[];
  /** The ones among them that become a file of this kind as they arrive, when the person asks for that. */
  convertsOnUpload?: string[];
}

export interface AppManifest {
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
  icon: LucideIcon;
  /** An app with a mark of its own draws it here; the others get a tile in their color with the icon on it. */
  Mark?: ComponentType<{ size: number }>;
  /** The page at the app's addresses. */
  Page: ComponentType<AppPageProps>;
  /** The home app also answers every address that no app claims. One app is the home app. */
  home?: boolean;
  /** What an address of the app shows, for the browser tab: "Recent" in "Recent - Open Drive". */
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
}

let installed: AppManifest[] = [];
const kinds = new Map<Kind, { kind: FileKind; app: AppManifest }>();

/** Sets the apps of this workspace, in the order the launcher shows them. Called once, before the first page. */
export function install(apps: AppManifest[]) {
  installed = apps;
  kinds.clear();
  for (const app of apps) {
    for (const kind of app.kinds ?? []) {
      if (kinds.has(kind.id) || isContainer(kind.id)) throw new Error(`Two apps declare the file kind "${kind.id}".`);
      kinds.set(kind.id, { kind, app });
    }
  }
  if (apps.filter((app) => app.home).length !== 1) throw new Error("Exactly one app is the home app.");
}

export const apps = () => installed;
export const appById = (id: string) => installed.find((app) => app.id === id);
export const homeApp = () => installed.find((app) => app.home)!;
/** Every kind an app declares, in launcher order. */
export const fileKinds = () => [...kinds.values()].map((entry) => entry.kind);
export const kindById = (id: Kind) => kinds.get(id)?.kind;
export const appOfKind = (id: Kind) => kinds.get(id)?.app;
/** The app an id names: its own id, or the id of a kind of file it makes. */
export const appFor = (id: string) => appById(id) ?? appOfKind(id);

/** The namespace an app's names and menus are translated in. */
export const messagesOf = (app: AppManifest) => app.messages ?? app.id;

/** An app's name in `locale`. */
export const appName = (app: AppManifest, locale?: Locale) => translateText(`${messagesOf(app)}.app.${app.id}.name`, app.name, locale);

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
