import { involved, type TodoListRecord, type TodoRecord } from "@open-workspace/todos-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Lists and to-dos (modules/todos, L2; decision 0029). A to-do's row holds what it is found by in columns, its list,
 * its owner, its parent, its state and where its planned block falls, and the rest as JSON text. Whom it involves
 * besides its owner, its related members and the one it is assigned to, is a table of its own.
 */
const tables = (big: string) => `
  CREATE TABLE todo_lists (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    is_primary INTEGER NOT NULL,
    title TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX todo_lists_owner ON todo_lists (workspace_id, owner_id);
  CREATE TABLE todos (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    list_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    parent_id TEXT,
    state TEXT NOT NULL,
    planned_from ${big},
    planned_to ${big},
    data TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX todos_owner ON todos (workspace_id, owner_id);
  CREATE INDEX todos_list ON todos (workspace_id, list_id);
  CREATE INDEX todos_parent ON todos (workspace_id, parent_id);
  CREATE INDEX todos_planned ON todos (workspace_id, owner_id, planned_from);
  CREATE TABLE todo_people (
    workspace_id TEXT NOT NULL,
    todo_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    role TEXT NOT NULL,
    PRIMARY KEY (workspace_id, todo_id, person_id),
    FOREIGN KEY (workspace_id, todo_id) REFERENCES todos (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX todo_people_person ON todo_people (workspace_id, person_id);
`;

/** L2's one step: lists, to-dos and whom each involves. */
export const todosMigration: Migration = { id: 181, name: "lists of to-dos, the to-dos, and whom each involves", sqlite: tables("INTEGER"), postgres: tables("BIGINT") };

const starredColumn = `
  ALTER TABLE todos ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX todos_starred ON todos (workspace_id, owner_id, starred);
`;
/** Adds the starred flag to to-dos for quick access in the Starred filter. */
export const todosStarredMigration: Migration = { id: 445, name: "starred flag on to-dos", sqlite: starredColumn, postgres: starredColumn };

export const todoTables = ["todo_lists", "todos", "todo_people"] as const;

export interface TodoListRow { workspace_id: string; id: string; owner_id: string; is_primary: number | boolean; title: string; version: number | string; created_at: number | string; updated_at: number | string }
export const todoListValues = (list: TodoListRecord) => [list.workspace, list.id, list.owner, list.primary ? 1 : 0, list.title, list.version, list.createdAt, list.updatedAt];
export const todoListRow = (row: TodoListRow): TodoListRecord => ({
  id: row.id, workspace: row.workspace_id, owner: row.owner_id, title: row.title, primary: Boolean(Number(row.is_primary)),
  version: Number(row.version), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface TodoRow {
  workspace_id: string; id: string; list_id: string; owner_id: string; parent_id: string | null; state: string;
  planned_from: number | string | null; planned_to: number | string | null; data: string; version: number | string; created_at: number | string; updated_at: number | string;
  starred: number | boolean;
}
export const todoValues = (todo: TodoRecord) => {
  const { workspace, id, list, owner, parent, state, plannedFrom, plannedTo, version, createdAt, updatedAt, starred, ...data } = todo;
  return [workspace, id, list, owner, parent ?? null, state, plannedFrom ?? null, plannedTo ?? null, JSON.stringify(data), version, createdAt, updatedAt, starred ? 1 : 0];
};
export const todoRow = (row: TodoRow): TodoRecord => ({
  ...JSON.parse(row.data), id: row.id, workspace: row.workspace_id, list: row.list_id, owner: row.owner_id,
  ...(row.parent_id !== null ? { parent: row.parent_id } : {}), state: row.state as TodoRecord["state"],
  ...(row.planned_from !== null ? { plannedFrom: Number(row.planned_from) } : {}), ...(row.planned_to !== null ? { plannedTo: Number(row.planned_to) } : {}),
  starred: Boolean(Number(row.starred)),
  version: Number(row.version), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});
/** The rows of `todo_people` for a to-do. */
export const todoPeople = (todo: TodoRecord) => involved(todo).map((entry) => [todo.workspace, todo.id, entry.person, entry.role]);
