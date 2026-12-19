import type { TodoRepository, TodoStore } from "@open-workspace/todos-server/repository";
import { todoListRow, todoListValues, todoPeople, todoRow, todoValues, type TodoListRow, type TodoRow } from "../schema/todos.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteTodos(database: SqliteDatabase): TodoRepository {
  const sql = (text: string) => database.prepare(text);
  const lists = sql("SELECT * FROM todo_lists WHERE workspace_id = ? AND owner_id = ? ORDER BY is_primary DESC, created_at, id");
  const list = sql("SELECT * FROM todo_lists WHERE workspace_id = ? AND id = ?");
  const putList = sql(`INSERT INTO todo_lists (workspace_id, id, owner_id, is_primary, title, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET owner_id = excluded.owner_id, is_primary = excluded.is_primary, title = excluded.title, version = excluded.version, updated_at = excluded.updated_at`);
  const removePeopleOfList = sql("DELETE FROM todo_people WHERE workspace_id = ? AND todo_id IN (SELECT id FROM todos WHERE workspace_id = ? AND list_id = ?)");
  const removeTodosOfList = sql("DELETE FROM todos WHERE workspace_id = ? AND list_id = ?");
  const removeList = sql("DELETE FROM todo_lists WHERE workspace_id = ? AND id = ?");
  const owned = sql("SELECT * FROM todos WHERE workspace_id = ? AND owner_id = ?");
  const involving = sql("SELECT t.* FROM todos t JOIN todo_people p ON p.workspace_id = t.workspace_id AND p.todo_id = t.id WHERE t.workspace_id = ? AND p.person_id = ?");
  const one = sql("SELECT * FROM todos WHERE workspace_id = ? AND id = ?");
  const steps = sql("SELECT * FROM todos WHERE workspace_id = ? AND parent_id = ?");
  const put = sql(`INSERT INTO todos (workspace_id, id, list_id, owner_id, parent_id, state, planned_from, planned_to, data, version, created_at, updated_at, starred) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET list_id = excluded.list_id, owner_id = excluded.owner_id, parent_id = excluded.parent_id, state = excluded.state,
      planned_from = excluded.planned_from, planned_to = excluded.planned_to, data = excluded.data, version = excluded.version, updated_at = excluded.updated_at, starred = excluded.starred`);
  const removePeople = sql("DELETE FROM todo_people WHERE workspace_id = ? AND todo_id = ?");
  const addPerson = sql("INSERT INTO todo_people (workspace_id, todo_id, person_id, role) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const removeStepPeople = sql("DELETE FROM todo_people WHERE workspace_id = ? AND todo_id IN (SELECT id FROM todos WHERE workspace_id = ? AND parent_id = ?)");
  const removeSteps = sql("DELETE FROM todos WHERE workspace_id = ? AND parent_id = ?");
  const remove = sql("DELETE FROM todos WHERE workspace_id = ? AND id = ?");
  const rows = (found: unknown[]) => (found as TodoRow[]).map(todoRow);
  const store = repositoryOf<TodoStore>(database, {
    listForIndex(workspace, after, limit) {
      const rows = database.prepare("SELECT id FROM todos WHERE workspace_id=? AND id>? ORDER BY id LIMIT ?").all(workspace, after, limit) as { id: string }[];
      return rows.map(row => row.id);
    },
    lists: (workspace, owner) => (lists.all(workspace, owner) as TodoListRow[]).map(todoListRow),
    list: (workspace, id) => { const row = list.get(workspace, id) as TodoListRow | undefined; return row && todoListRow(row); },
    putList: (entry) => void putList.run(...todoListValues(entry)),
    removeList: (workspace, id) => { removePeopleOfList.run(workspace, workspace, id); removeTodosOfList.run(workspace, id); removeList.run(workspace, id); },
    owned: (workspace, owner) => rows(owned.all(workspace, owner)),
    // Keep both lookups indexed. Combining them with OR scans every task in the workspace per batch.
    itemsAndSteps: (workspace, ids) => ids.length === 0 ? [] : rows(database.prepare(`WITH wanted AS (SELECT value AS id FROM json_each(?))
      SELECT * FROM todos WHERE workspace_id = ? AND id IN wanted
      UNION ALL SELECT * FROM todos WHERE workspace_id = ? AND parent_id IN wanted AND id NOT IN wanted`)
      .all(JSON.stringify(ids), workspace, workspace)),
    inLists: (workspace, ids) => ids.length === 0 ? [] : rows(database.prepare(`SELECT * FROM todos WHERE workspace_id = ? AND list_id IN (${ids.map(() => "?").join(", ")})`).all(workspace, ...ids)),
    involving: (workspace, person) => rows(involving.all(workspace, person)),
    todo: (workspace, id) => { const row = one.get(workspace, id) as TodoRow | undefined; return row && todoRow(row); },
    steps: (workspace, parent) => rows(steps.all(workspace, parent)),
    planned: (workspace, owners, from, to) => owners.length === 0 ? [] : rows(database.prepare(`SELECT * FROM todos WHERE workspace_id = ? AND owner_id IN (${owners.map(() => "?").join(", ")})
      AND state = 'open' AND planned_from IS NOT NULL AND planned_from < ? AND planned_to > ?`).all(workspace, ...owners, to, from)),
    listOpenWithDue: (workspace, limit = 500) => {
      const found = workspace
        ? database.prepare("SELECT * FROM todos WHERE workspace_id = ? AND state = 'open' AND data LIKE '%\"due\"%' ORDER BY updated_at ASC LIMIT ?").all(workspace, limit)
        : database.prepare("SELECT * FROM todos WHERE state = 'open' AND data LIKE '%\"due\"%' ORDER BY updated_at ASC LIMIT ?").all(limit);
      return rows(found).filter((entry) => entry.due !== undefined);
    },
    putTodo: (entry) => {
      put.run(...todoValues(entry));
      removePeople.run(entry.workspace, entry.id);
      for (const values of todoPeople(entry)) addPerson.run(...values);
    },
    removeTodo: (workspace, id) => {
      removeStepPeople.run(workspace, workspace, id);
      removeSteps.run(workspace, id);
      removePeople.run(workspace, id);
      remove.run(workspace, id);
    },
  }, { readJoins: ["planned"] });
  return { ...store, proposeAtomically: change => store.atomically(inside => withTransactionReads(database, () => change(inside))) };
}
