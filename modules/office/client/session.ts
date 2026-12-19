import type { FUniver } from "@univerjs/core/facade";
import type { IUniverCollaborationClientConfig } from "@univerjs-pro/collaboration-client";
import type { DocumentReviewSetting } from "@open-workspace/core/office-review";
import type * as shell from "@open-workspace/client-core/editor/session";
import type { OfficeLinkTarget } from "./link-target";
import type { MentionHost } from "./mentions";

/*
 * What the Univer editors add to the platform's editor contract (platform/client-core/src/editor/session.ts): the Facade
 * and the command registry, which their menus and tools run on. The names below are the platform's, narrowed
 * to a Univer session, so a product module reads the same whichever editor it is.
 */
export type { AppActions, Exchange, MountOptions, SelectionFormat } from "@open-workspace/client-core/editor/session";

/** Access to the editor's registered commands, so the UI can tell an installed feature from a missing one. */
export interface CommandBridge {
  has(id: string): boolean;
  execute(id: string, params?: object): Promise<boolean>;
  /** Resolve a mention of a root or reply within the current document. */
  threadOfComment?(unitId: string, commentId: string, signal: AbortSignal): Promise<{ subUnitId: string; threadId: string } | undefined>;
  /** Locate the live anchor only after the SDK has found this thread in the requested subunit. */
  openComment?(kind: string, unitId: string, subUnitId: string, threadId: string, locate?: (ref: string) => boolean | Promise<boolean>, signal?: AbortSignal): Promise<boolean>;
  watchActiveComment?(
    listener: (info: { unitId: string; subUnitId: string; threadId: string; commentId: string; text?: string } | null) => void,
  ): () => void;
  /** The comment a card shows: `<unit>-<sheet, slide or part>-<comment>`, as the SDK names the card after its place. */
  commentOf?(card: string): Promise<{ unitId: string; subUnitId: string; threadId: string; commentId: string; text?: string } | null>;
  /** Sets one of the SDK's context values, the switches its features read. */
  setContext(key: string, value: boolean): void;
}

/**
 * One mounted Univer editor. Products extend it with their own Facade roots. The registry (registry.ts) adds
 * `watch`, which is the same for all of them.
 */
export interface EditorSession extends Omit<shell.EditorSession, "watch"> {
  api: FUniver;
  commands: CommandBridge;
  /** Restores a Part T task selection anchor (`doc:<start>-<end>`, `slide:<id>[:<element>]`, or `[<sheet>!]<A1>`). */
  focusSelectionAnchor?(anchor: string): boolean | Promise<boolean>;
  focusMentionShape?(elementId: string, sheetId?: string): boolean;
  /** Navigates to an Office resource link target (`?range=`, `?slide=`, or `?heading=`; LK1; CHAT-129). */
  focusLinkTarget?(target: OfficeLinkTarget): boolean | Promise<boolean>;
  /**
   * The document's "Agent changes need review" as the editor read it from the server once it opened (AP5), which File ›
   * Agent changes follows: disabled with the reason where it cannot be turned on and is off. Absent until it is read,
   * and without a workspace server.
   */
  review?: Pick<DocumentReviewSetting, "enabled" | "limit">;
  /**
   * Set on a browser agent's page (AGP-053, agent-page.ts): the editor works as this app, its name or "" where the
   * workspace did not say, and the actions that are the person's own are disabled.
   */
  agent?: { app: string };
  /** Where @ asks for a person (MN2, mentions.tsx): set on a document, workbook or presentation shared through the workspace server. */
  mentionHost?: MentionHost;
  /** Optional listener for selection or text-editing state changes that do not flow through `CommandExecuted`. */
  watchSelection?: (listener: () => void) => () => void;
}

/**
 * What an Office editor may be mounted with beyond the platform's options. `view`: the document is only shown, from
 * where the SDK's configuration says, as a worktree's merge preview is (AP5): nothing is collaborated, saved or kept
 * in the browser, and the canvas is held as a viewer's.
 */
export interface OfficeMountOptions extends shell.MountOptions {
  view?: Pick<IUniverCollaborationClientConfig, "snapshotServerUrl" | "override">;
}

export type MountEditor<S extends EditorSession = EditorSession> =
  (container: HTMLElement, file: shell.EditorDialogProps["file"], data: unknown, options: OfficeMountOptions) => Promise<S>;
export type EditorContext<S extends EditorSession = EditorSession> = shell.EditorContext<S>;
/** A product is one module. Adding a product means adding a module and one line in `registry.ts`. */
export type ProductModule<S extends EditorSession = EditorSession> = shell.EditorModule<S>;
