import type { Caller } from "./documents.ts";
import { token } from "./module.ts";

/*
 * Data in documents that pages bind to (docs/design/sites.md, section 5; decision 0005): the general binding contract.
 * A module that shows a document's data on a page of its own, as Sites does, asks it; a module that keeps documents
 * answers it for its kind, as the office module does for spreadsheets with the headless Univer. Neither knows the
 * other, and no engine comes into the platform.
 *
 * A binding is kept by what stays when people edit the document: the worksheet's id and a named range's or a table's
 * id, never a cell address, which drifts when rows are inserted above it (SITE-04). The first row of the target is
 * its header row, and a field is a column named by its header, so inserting or moving columns keeps it. Every call is
 * made as the caller, the visitor of a page and never its author (SITE-07), and a write is the caller's own change of
 * the document, through collaboration where there is collaboration (SITE-05).
 */

/** What a cell holds, as a page reads and writes it. */
export type BoundCell = string | number | boolean | null;

/** Where bound data is, by ids that stay. */
export interface BoundTarget {
  /** The document, a file of Drive. */
  source: string;
  /** The worksheet's id. */
  sheet: string;
  /** A named range's id, or a table's. */
  target: { name: string } | { table: string };
}

/** What a target holds as it is now: its header row, its records, and where they are, for people to read. */
export interface BoundData {
  headers: string[];
  rows: BoundCell[][];
  /** The worksheet's name and the target's name as people see them now. */
  sheetName: string;
  targetName: string;
  /** The cells the target covers now, such as A6:C21, header row included. */
  range: string;
  /** The document's revision the data was read at. */
  revision: number;
}

/** What a document offers to bind: its worksheets, named ranges and tables, by id, with where each is now. */
export interface BindableParts {
  sheets: { id: string; name: string }[];
  names: { id: string; name: string; sheet: string; range: string }[];
  tables: { id: string; name: string; sheet: string; range: string }[];
}

/** A target that cannot be found any more: its named range, table or worksheet was deleted. It needs repair. */
export class BindingBroken extends Error {}

/** A record that changed since the caller saw it: what it holds now, so that the outcome can be said (SAT-07). */
export class BindingConflict extends Error {
  readonly current: Record<string, BoundCell>;
  constructor(message: string, current: Record<string, BoundCell>) {
    super(message);
    this.current = current;
  }
}

export interface BindingProvider {
  /** The kinds of document it answers for, as Drive names them: `sheet`. */
  readonly kinds: readonly string[];
  /** What the document offers to bind. Needs `read`. */
  describe(caller: Caller, source: string): Promise<BindableParts>;
  /**
   * Keeps a range picked by its address, such as A5:C20 of a worksheet named or by id, as a named range of the
   * document, made as the caller's change: binding to it then follows inserted and deleted rows. Needs `edit`.
   */
  pin(caller: Caller, source: string, sheet: string, range: string, name?: string): Promise<BoundTarget & { targetName: string; range: string; headers: string[] }>;
  /** The target's header row and records as they are now, read as the caller. Throws `BindingBroken`. */
  read(caller: Caller, bound: BoundTarget): Promise<BoundData>;
  /**
   * Adds a record as the last row of the target, its values by header, as the caller's own change; answers once the
   * change is kept. Throws `BindingBroken`.
   */
  append(caller: Caller, bound: BoundTarget, values: Record<string, BoundCell>): Promise<{ row: number; revision: number }>;
  /**
   * Changes cells of one record, the `row`-th below the header row, as the caller's own change, when the record still
   * holds `expected` for those headers; `BindingConflict` with what it holds now otherwise. Answers the record as it is
   * afterwards, formulas worked out.
   */
  update(caller: Caller, bound: BoundTarget, row: number, expected: Record<string, BoundCell>, values: Record<string, BoundCell>): Promise<{ record: Record<string, BoundCell>; revision: number }>;
  /**
   * The target as it would be with these values, formulas worked out, read as the caller and kept nowhere: trying values
   * without saving them.
   */
  trial(caller: Caller, bound: BoundTarget, changes: { row: number; values: Record<string, BoundCell> }[]): Promise<BoundData>;
}

/** The binding provider for spreadsheets. The office module provides it. */
export const BINDING_PROVIDER = token<BindingProvider>("workspace.bindings", "the data of documents that pages bind to");
