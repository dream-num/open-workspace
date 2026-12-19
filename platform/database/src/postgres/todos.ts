import type { TodoRepository, TodoStore } from "@open-workspace/todos-server/repository";
import { todoListRow, todoListValues, todoPeople, todoRow, todoValues, type TodoListRow, type TodoRow } from "../schema/todos.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase } from "./database.ts";

export function postgresTodos(database: PostgresDatabase): TodoRepository {
  const store = todos(database, []);
  const guarded = todos(database, ["access", "calendar", "config", "drive", "identity", "meet", "minutes", "organization", "recording", "transcription"]);
  return { ...store, proposeAtomically: change => guarded.atomically(inside => withTransactionReads(database, () => change(inside))) };
}

function todos(database: PostgresDatabase, reads: string[]) {
  return repositoryOf<TodoStore & Required<Pick<TodoRepository, "itemsForIndex">>>(database, {
    async itemsForIndex(on, workspace, ids) {
      const result = await on.query<{ item: TodoRow; parent: TodoListRow | null }>(`
        SELECT row_to_json(t) AS item, row_to_json(l) AS parent FROM todos t
        LEFT JOIN todo_lists l ON l.workspace_id=t.workspace_id AND l.id=t.list_id
        WHERE t.workspace_id=$1 AND t.id=ANY($2::text[])`, [workspace, ids]);
      return result.rows.map(({ item, parent }) => ({ item: todoRow(item), ...(parent && { list: todoListRow(parent) }) }));
    },
    async listForIndex(on, workspace, after, limit) {
      const { rows } = await on.query<{ id: string }>("SELECT id FROM todos WHERE workspace_id=$1 AND id>$2 ORDER BY id LIMIT $3", [workspace, after, limit]);
      return rows.map(row => row.id);
    },
    lists: async (on, workspace, owner) =>
      (await on.query<TodoListRow>("SELECT * FROM todo_lists WHERE workspace_id = $1 AND owner_id = $2 ORDER BY is_primary DESC, created_at, id", [workspace, owner])).rows.map(todoListRow),
    async list(on, workspace, id) {
      const row = (await on.query<TodoListRow>("SELECT * FROM todo_lists WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && todoListRow(row);
    },
    async putList(on, entry) {
      await on.query(`INSERT INTO todo_lists (workspace_id, id, owner_id, is_primary, title, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, id) DO UPDATE SET owner_id = excluded.owner_id, is_primary = excluded.is_primary, title = excluded.title, version = excluded.version, updated_at = excluded.updated_at`, todoListValues(entry));
    },
    async removeList(on, workspace, id) {
      await on.query("DELETE FROM todo_people WHERE workspace_id = $1 AND todo_id IN (SELECT id FROM todos WHERE workspace_id = $1 AND list_id = $2)", [workspace, id]);
      await on.query("DELETE FROM todos WHERE workspace_id = $1 AND list_id = $2", [workspace, id]);
      await on.query("DELETE FROM todo_lists WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    owned: async (on, workspace, owner) => (await on.query<TodoRow>("SELECT * FROM todos WHERE workspace_id = $1 AND owner_id = $2", [workspace, owner])).rows.map(todoRow),
    itemsAndSteps: async (on, workspace, ids) => ids.length === 0 ? [] : (await on.query<TodoRow>(
      "SELECT * FROM todos WHERE workspace_id = $1 AND (id = ANY($2::text[]) OR parent_id = ANY($2::text[]))", [workspace, ids])).rows.map(todoRow),
    inLists: async (on, workspace, ids) => ids.length === 0 ? [] : (await on.query<TodoRow>("SELECT * FROM todos WHERE workspace_id = $1 AND list_id = ANY($2::text[])", [workspace, ids])).rows.map(todoRow),
    involving: async (on, workspace, person) => (await on.query<TodoRow>(`SELECT t.* FROM todos t JOIN todo_people p ON p.workspace_id = t.workspace_id AND p.todo_id = t.id
      WHERE t.workspace_id = $1 AND p.person_id = $2`, [workspace, person])).rows.map(todoRow),
    async todo(on, workspace, id) {
      const row = (await on.query<TodoRow>("SELECT * FROM todos WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && todoRow(row);
    },
    steps: async (on, workspace, parent) => (await on.query<TodoRow>("SELECT * FROM todos WHERE workspace_id = $1 AND parent_id = $2", [workspace, parent])).rows.map(todoRow),
    planned: async (on, workspace, owners, from, to) => owners.length === 0 ? [] : (await on.query<TodoRow>(`SELECT * FROM todos WHERE workspace_id = $1 AND owner_id = ANY($2::text[])
      AND state = 'open' AND planned_from IS NOT NULL AND planned_from < $3 AND planned_to > $4`, [workspace, owners, to, from])).rows.map(todoRow),
    listOpenWithDue: async (on, workspace, limit = 500) => {
      const result = workspace
        ? await on.query<TodoRow>("SELECT * FROM todos WHERE workspace_id = $1 AND state = 'open' AND data LIKE '%\"due\"%' ORDER BY updated_at ASC LIMIT $2", [workspace, limit])
        : await on.query<TodoRow>("SELECT * FROM todos WHERE state = 'open' AND data LIKE '%\"due\"%' ORDER BY updated_at ASC LIMIT $1", [limit]);
      return result.rows.map(todoRow).filter((entry) => entry.due !== undefined);
    },
    async putTodo(on, entry) {
      await on.query(`INSERT INTO todos (workspace_id, id, list_id, owner_id, parent_id, state, planned_from, planned_to, data, version, created_at, updated_at, starred)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (workspace_id, id) DO UPDATE SET list_id = excluded.list_id, owner_id = excluded.owner_id, parent_id = excluded.parent_id, state = excluded.state,
          planned_from = excluded.planned_from, planned_to = excluded.planned_to, data = excluded.data, version = excluded.version, updated_at = excluded.updated_at, starred = excluded.starred`, todoValues(entry));
      await on.query("DELETE FROM todo_people WHERE workspace_id = $1 AND todo_id = $2", [entry.workspace, entry.id]);
      for (const values of todoPeople(entry)) {
        await on.query("INSERT INTO todo_people (workspace_id, todo_id, person_id, role) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", values);
      }
    },
    async removeTodo(on, workspace, id) {
      await on.query("DELETE FROM todo_people WHERE workspace_id = $1 AND todo_id IN (SELECT id FROM todos WHERE workspace_id = $1 AND parent_id = $2)", [workspace, id]);
      await on.query("DELETE FROM todos WHERE workspace_id = $1 AND parent_id = $2", [workspace, id]);
      await on.query("DELETE FROM todo_people WHERE workspace_id = $1 AND todo_id = $2", [workspace, id]);
      await on.query("DELETE FROM todos WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
  }, { lock: "todos", reads, readJoins: ["planned"] });
}
