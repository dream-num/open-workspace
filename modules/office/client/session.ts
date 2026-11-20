import type { FUniver } from "@univerjs/core/facade";
import type * as shell from "../../../platform/client-core/src/editor/session";

/*
 * What the Univer editors add to the platform's editor contract (platform/client-core/src/editor/session.ts): the Facade
 * and the command registry, which their menus and tools run on. The names below are the platform's, narrowed
 * to a Univer session, so a product module reads the same whichever editor it is.
 */
export type { AppActions, Exchange, MountOptions, SelectionFormat } from "../../../platform/client-core/src/editor/session";

/** Access to the editor's registered commands, so the UI can tell an installed feature from a missing one. */
export interface CommandBridge {
  has(id: string): boolean;
  execute(id: string, params?: object): Promise<boolean>;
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
}

export type MountEditor<S extends EditorSession = EditorSession> = shell.MountEditor<S>;
export type EditorContext<S extends EditorSession = EditorSession> = shell.EditorContext<S>;
/** A product is one module. Adding a product means adding a module and one line in `registry.ts`. */
export type ProductModule<S extends EditorSession = EditorSession> = shell.EditorModule<S>;
