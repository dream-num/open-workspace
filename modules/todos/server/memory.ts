import { involved, type TodoListRecord, type TodoRecord, type TodoRepository } from "./repository.ts";

/* Lists and to-dos in memory: the repository's second implementation, for tests. */
export function memoryTodos(): TodoRepository {
  let state = { lists: new Map<string, TodoListRecord>(), todos: new Map<string, TodoRecord>() };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (workspace: string, id: string) => `${workspace}\n${id}`;
  const all = (workspace: string) => [...state.todos.values()].filter((todo) => todo.workspace === workspace);
  const store: TodoRepository = {
    async listForIndex(workspace, after, limit) {
      return [...state.todos.values()].filter(row => row.workspace === workspace && row.id > after).map(row => row.id).sort().slice(0, limit);
    },
    proposeAtomically: change => store.atomically(change),
    async lists(workspace, owner) {
      return [...state.lists.values()].filter((list) => list.workspace === workspace && list.owner === owner)
        .sort((left, right) => Number(right.primary) - Number(left.primary) || left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async list(workspace, id) { const found = state.lists.get(key(workspace, id)); return found && copy(found); },
    async putList(list) { state.lists.set(key(list.workspace, list.id), copy(list)); },
    async removeList(workspace, id) {
      state.lists.delete(key(workspace, id));
      for (const todo of all(workspace)) if (todo.list === id) state.todos.delete(key(workspace, todo.id));
    },
    async owned(workspace, owner) { return all(workspace).filter((todo) => todo.owner === owner).map(copy); },
    async itemsAndSteps(workspace, ids) {
      const wanted = new Set(ids);
      return all(workspace).filter(todo => wanted.has(todo.id) || (todo.parent && wanted.has(todo.parent))).map(copy);
    },
    async inLists(workspace, lists) { return all(workspace).filter((todo) => lists.includes(todo.list)).map(copy); },
    async involving(workspace, person) { return all(workspace).filter((todo) => involved(todo).some((entry) => entry.person === person)).map(copy); },
    async todo(workspace, id) { const found = state.todos.get(key(workspace, id)); return found && copy(found); },
    async steps(workspace, parent) { return all(workspace).filter((todo) => todo.parent === parent).map(copy); },
    async planned(workspace, owners, from, to) {
      return all(workspace).filter((todo) => owners.includes(todo.owner) && todo.state === "open" && todo.plannedFrom !== undefined && todo.plannedTo !== undefined
        && todo.plannedFrom < to && todo.plannedTo > from).map(copy);
    },
    async listOpenWithDue(workspace, limit = 500) {
      return [...state.todos.values()]
        .filter((todo) => (!workspace || todo.workspace === workspace) && todo.state === "open" && todo.due !== undefined)
        .slice(0, limit)
        .map(copy);
    },
    async putTodo(todo) { state.todos.set(key(todo.workspace, todo.id), copy(todo)); },
    async removeTodo(workspace, id) {
      state.todos.delete(key(workspace, id));
      for (const todo of all(workspace)) if (todo.parent === id) state.todos.delete(key(workspace, todo.id));
    },
    async atomically(change) {
      const before = { lists: new Map(state.lists), todos: new Map(state.todos) };
      try { return await change(store); } catch (problem) { state = before; throw problem; }
    },
  };
  return store;
}
