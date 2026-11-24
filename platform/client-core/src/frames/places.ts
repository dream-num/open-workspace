import type { CSSProperties, ReactNode, Ref } from "react";

/*
 * The frames' places (U2, docs/design/interface.md, section 6). A frame is a layout with named places: the platform
 * fills them, the frame decides where they stand. A frame is given what to draw and never the engine: the editor's node
 * arrives as a place like any other, already made, and the frame only puts it somewhere. An empty place is
 * `undefined` or `false`, and a frame draws nothing for it.
 */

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
