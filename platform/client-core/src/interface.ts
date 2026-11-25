import type { ComponentType } from "react";
import type { CommandCatalog, EditorArrangement } from "./ui/arrange";
import type { EditorFrameProps, HomeFrameProps, ShellBarFrameProps } from "./frames/places";
import type { NavigationArrangement, NavigationEntry, NavigationPlace } from "./navigation";

/*
 * What an interface pack is built against (U2, docs/design/interface.md, section 2). A pack decides how the workspace
 * looks and where its commands sit, and nothing else: it defines no command, grants no permission and calls no server.
 * The application installs one pack before the first page draws (apps/web), and a frame or an arrangement the pack
 * leaves out is the platform's own: frames that draw their places in order with no layout (frames/own.tsx), and each
 * editor's declared arrangement. Google's layout, as docs/ui/ records it, is the pack `google` (interfaces/google).
 */

/** The version of this contract. A pack names the one it was built for and is refused at start if it differs. */
export const INTERFACE_CONTRACT = 1;

export interface InterfacePack {
  /** A short name, such as "google". */
  id: string;
  /** What the pack is called where packs are offered. A name, not a message: a pack brings no texts of its own. */
  name: string;
  version: string;
  /** The `INTERFACE_CONTRACT` it was built for. */
  contract: number;
  /** The product it follows, where its measures are recorded, as `docs/ui/` for the pack `google`. */
  reference: string;
  /**
   * The token set's custom properties and contexts, which the application loads as a stylesheet before the first
   * page (`tokens.css`), so that nothing waits for a script to have a color. Listed here so that a page can say
   * which contexts the pack has (`theme`, `shape`, `font`).
   */
  tokens: { stylesheet: string; contexts: Record<string, readonly string[]> };
  /**
   * The stylesheets over the components' class names (`skinClasses` in skin.ts), which the application loads, in this
   * order, after the client core's base.css. The stylesheets that load with a component's own chunk (the editor
   * shell's ui/ui.css, the Share dialog's, the people picker's, voice input's, the side panels' and the embedded
   * pages') stay beside their components.
   */
  skin?: { stylesheets: readonly string[] };
  /**
   * The frames, each given the places of frames/places.ts. Absent: the platform's own (frames/own.tsx), which draw the
   * places in order and lay out nothing. A frame keeps the class names and attributes the platform's own put on the
   * outermost element (`ph-bar`, `editor-shell`, `ph-file-home`, `data-print-restricted`), which the apps' stylesheets
   * and the print restriction read.
   */
  frames?: {
    bar?: ComponentType<ShellBarFrameProps>;
    editor?: ComponentType<EditorFrameProps>;
    home?: ComponentType<HomeFrameProps>;
  };
  arrange?: {
    /**
     * Where an editor's commands sit for a kind of file. Given the catalog of its commands and the editor's own
     * arrangement; `undefined` keeps the editor's own. Checked against the catalog when the editor opens.
     */
    editor?(kind: string, commands: CommandCatalog<unknown>, own: EditorArrangement): EditorArrangement | undefined;
    /**
     * Where a place's navigation entries stand, and in which groups (navigation.ts). Given the entries the platform
     * offers there, which already follow who may see what, and the platform's own order; `undefined` keeps that order.
     * An entry left out is not drawn in that place, which forbids nothing.
     */
    navigation?(place: NavigationPlace, entries: readonly NavigationEntry[], own: NavigationArrangement): NavigationArrangement | undefined;
  };
}

let installed: InterfacePack | undefined;

/** Why a pack cannot be installed, or `undefined` when it can. */
export function refusal(pack: InterfacePack): string | undefined {
  if (!pack.id) return "An interface pack needs an id.";
  if (pack.contract !== INTERFACE_CONTRACT) {
    return `The interface pack "${pack.id}" was built for contract ${pack.contract}; this workspace offers contract ${INTERFACE_CONTRACT}.`;
  }
}

/**
 * Installs the page's interface pack, before the first page draws. A pack built for another contract is refused with
 * the reason, and the page keeps the platform's own frames and arrangements; the call says whether it was installed.
 */
export function installPack(pack: InterfacePack): boolean {
  const reason = refusal(pack);
  if (reason) {
    console.error(reason);
    return false;
  }
  installed = pack;
  return true;
}

/** The pack installed on this page, if any. */
export const currentPack = (): InterfacePack | undefined => installed;
