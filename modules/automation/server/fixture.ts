import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability, CallFinding } from "@open-workspace/server-core/capabilities";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * A module made for the tests alone (`testing: true`): the server has it only when it runs for them. The acceptance
 * scenarios of Flows are about a mail arriving, a row added to a sheet with named columns and a message sent in Chat
 * (FAT-02 to FAT-11), and those modules are built beside this one. This fixture stands in for them with the same
 * shapes: an event when a mail arrives, a table whose columns are named and whose editors are listed, whose "add row"
 * previews and checks its columns, a message that reaches outside, and a to-do with an owner and a due day (FAT-13).
 * What the real modules offer replaces it.
 */

const mailReceived: EventDefinition = {
  type: "flowsfixture.mail.received", version: 1, resource: "flowsfixture.mail",
  description: "A mail arrived in the test mailbox, a stand-in for Mail's own event in the tests of Flows.",
  data: { type: "object", required: ["id", "from", "subject"], properties: { id: { type: "string" }, from: { type: "string" }, subject: { type: "string" }, text: { type: "string", description: "The mail's text." } } },
};

interface Table { id: string; name: string; columns: string[]; rows: Record<string, unknown>[]; owner: string; editors: Set<string> }
interface Todo { id: string; title: string; owner: string | null; due: string | null; by: string }
interface Place { mails: Map<string, { id: string; from: string; subject: string; text: string }>; tables: Map<string, Table>; messages: { id: string; space: string; text: string; by: string }[]; todos: Todo[] }

const shape = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({ type: "object", properties, required, additionalProperties: false });
const definition = (id: string, acts: NonNullable<CapabilityDefinition["acts"]>, kind: "query" | "command", description: string, input: JsonSchema & { type: "object" }, output: JsonSchema, more: Partial<CapabilityDefinition> = {}): CapabilityDefinition => ({
  id, acts, version: 1, module: "flowsfixture", kind, effect: kind === "query" ? "none" : "write", idempotent: kind === "query", execution: "inline",
  channels: ["http", "mcp", "cli", "automation"], openWorld: false, requires: { scopes: [kind === "query" ? "read" : "write"] }, description, input, output, ...more,
});
const tableView = shape({ id: { type: "string" }, name: { type: "string" }, columns: { type: "array", items: { type: "string" } }, rows: { type: "array", items: { type: "object" } } }, ["id", "name", "columns"]);

export const flowsFixture: ServerModule = {
  manifest: { id: "flowsfixture", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [EVENTS], events: [mailReceived] },
  start(_context, services) {
    const events = services.get(EVENTS);
    const places = new Map<string, Place>();
    const place = (context: ExecutionContext) => {
      let found = places.get(context.workspace);
      if (!found) { found = { mails: new Map(), tables: new Map(), messages: [], todos: [] }; places.set(context.workspace, found); }
      return found;
    };
    const table = (context: ExecutionContext, id: string) => {
      const found = place(context).tables.get(id);
      if (!found) throw new WorkspaceError("not_found", "There is no such table. flowsfixture.table.create makes one.");
      return found;
    };
    const shown = (entry: Table) => ({ id: entry.id, name: entry.name, columns: entry.columns, rows: entry.rows });
    const owning = (context: ExecutionContext, entry: Table) => {
      if (entry.owner !== context.actor.id) throw new WorkspaceError("forbidden", `Only the owner of ${entry.name} may change its columns and who edits it.`);
    };
    /** What adding a row would refuse, as findings the checks before turning a flow on show (FLW-020). */
    const problems = (context: ExecutionContext, input: { table: string; row: Record<string, unknown> }): CallFinding[] => {
      const entry = place(context).tables.get(input.table);
      if (!entry) return [{ code: "table_missing", message: "The table this step adds a row to is gone.", fix: "Choose another table.", path: "/table" }];
      const found: CallFinding[] = [];
      if (!entry.editors.has(context.actor.id)) found.push({ code: "forbidden", message: `${context.actor.name} can no longer edit ${entry.name}.`, fix: `Ask the owner of ${entry.name} for access.`, path: "/table" });
      for (const column of Object.keys(input.row)) {
        if (!entry.columns.includes(column)) found.push({ code: "column_missing", message: `${entry.name} has no column ${column} any more, which this step writes to.`, fix: `Choose a column ${entry.name} has, or add ${column} back to it.`, path: `/row/${column}` });
      }
      return found;
    };
    const capabilities: Capability[] = [
      {
        definition: definition("flowsfixture.mail.deliver", { act: "send_as", resource: "mail.message", reaches: ["people"] }, "command", "Delivers a mail to the test mailbox, a stand-in for a mail arriving in Mail: publishes flowsfixture.mail.received with its id, sender and subject. Answers with the mail's id.",
          shape({ from: { type: "string" }, subject: { type: "string" }, text: { type: "string" } }, ["from", "subject", "text"]), shape({ id: { type: "string" } }, ["id"])),
        async run(input, context) {
          const mail = { id: randomUUID(), ...(input as { from: string; subject: string; text: string }) };
          place(context).mails.set(mail.id, mail);
          await events.publish(context, mailReceived.type, mail, { subject: mail.id });
          return { id: mail.id };
        },
      },
      {
        definition: definition("flowsfixture.mail.read", { act: "read", resource: "mail.message" }, "query", "Reads a mail of the test mailbox by its id: its sender, subject and text. A stand-in for Mail's own reading, for the tests of Flows.",
          shape({ id: { type: "string" } }, ["id"]), shape({ id: { type: "string" }, from: { type: "string" }, subject: { type: "string" }, text: { type: "string" } }, ["id", "from", "subject", "text"])),
        run(input, context) {
          const mail = place(context).mails.get((input as { id: string }).id);
          if (!mail) throw new WorkspaceError("not_found", "There is no such mail.");
          return mail;
        },
      },
      {
        definition: definition("flowsfixture.table.create", { act: "create", resource: "drive.file" }, "command", "Makes a table with named columns, a stand-in for a sheet whose first row names its columns. Its maker owns and edits it. Answers with the table.",
          shape({ name: { type: "string", minLength: 1 }, columns: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } }, ["name", "columns"]), tableView),
        run(input, context) {
          const { name, columns } = input as { name: string; columns: string[] };
          const entry: Table = { id: randomUUID(), name, columns: [...columns], rows: [], owner: context.actor.id, editors: new Set([context.actor.id]) };
          place(context).tables.set(entry.id, entry);
          return shown(entry);
        },
      },
      {
        definition: definition("flowsfixture.table.read", { act: "read", resource: "drive.file" }, "query", "Reads a table of the tests: its name, its columns and its rows, each row a set of values by column. A stand-in for reading a sheet.",
          shape({ table: { type: "string" } }, ["table"]), tableView),
        run: (input, context) => shown(table(context, (input as { table: string }).table)),
      },
      {
        definition: definition("flowsfixture.table.column.remove", { act: "edit", resource: "drive.file" }, "command", "Removes a column from a table of the tests, as deleting a sheet's column does; only its owner may. Answers with the table as it is afterwards.",
          shape({ table: { type: "string" }, column: { type: "string" } }, ["table", "column"]), tableView, { effect: "destructive", idempotent: true }),
        run(input, context) {
          const { table: id, column } = input as { table: string; column: string };
          const entry = table(context, id);
          owning(context, entry);
          entry.columns = entry.columns.filter((name) => name !== column);
          return shown(entry);
        },
      },
      {
        definition: definition("flowsfixture.table.access.set", { act: "manage_access", resource: "drive.file", reaches: ["people"] }, "command", "Gives a person edit access to a table of the tests, or takes it away; only its owner may, and may take their own away. A stand-in for sharing a sheet.",
          shape({ table: { type: "string" }, person: { type: "string" }, edit: { type: "boolean" } }, ["table", "person", "edit"]), shape({ editors: { type: "array", items: { type: "string" } } }, ["editors"]), { idempotent: true }),
        run(input, context) {
          const { table: id, person, edit } = input as { table: string; person: string; edit: boolean };
          const entry = table(context, id);
          owning(context, entry);
          if (edit) entry.editors.add(person); else entry.editors.delete(person);
          return { editors: [...entry.editors] };
        },
      },
      {
        definition: definition("flowsfixture.table.row.add", { act: "edit", resource: "drive.file" }, "command", "Adds a row to a table of the tests, its values by column name, as a sheet's Add row step does. Previews what it would add without adding it. Answers with the row's number and its values.",
          shape({ table: { type: "string", description: "The table's id." }, row: { type: "object", description: "The values, by column name.", additionalProperties: true } }, ["table", "row"]),
          shape({ row: { type: "integer" }, values: { type: "object" }, preview: { type: "boolean" } }, ["row", "values"]), { preview: true }),
        check: (input, context) => problems(context, input as { table: string; row: Record<string, unknown> }),
        run(input, context) {
          const { table: id, row } = input as { table: string; row: Record<string, unknown> };
          const entry = table(context, id);
          if (!entry.editors.has(context.actor.id)) throw new WorkspaceError("forbidden", `${context.actor.name} can no longer edit ${entry.name}.`);
          const unknown = Object.keys(row).filter((column) => !entry.columns.includes(column));
          if (unknown.length) throw new WorkspaceError("invalid_input", `${entry.name} has no column ${unknown.join(", ")}.`);
          if (context.preview) return { row: entry.rows.length + 1, values: row, preview: true };
          entry.rows.push(row);
          return { row: entry.rows.length, values: row };
        },
      },
      {
        definition: definition("flowsfixture.chat.message.send", { act: "post", resource: "chat.message", reaches: ["people", "outside"] }, "command", "Sends a message to a space of the test chat, a stand-in for Chat: once sent it is read by others, so it reaches outside the flow and cannot be previewed. Answers with the message's id.",
          shape({ space: { type: "string" }, text: { type: "string", minLength: 1 } }, ["space", "text"]), shape({ id: { type: "string" } }, ["id"]), { effect: "external", openWorld: true }),
        run(input, context) {
          const message = { id: randomUUID(), ...(input as { space: string; text: string }), by: context.actor.id };
          place(context).messages.push(message);
          return { id: message.id };
        },
      },
      {
        definition: definition("flowsfixture.chat.message.list", { act: "read", resource: "chat.message" }, "query", "Lists the messages of a space of the test chat, oldest first, each with its text and who sent it. A stand-in for reading a space in Chat.",
          shape({ space: { type: "string" } }, ["space"]), { type: "array", items: shape({ id: { type: "string" }, space: { type: "string" }, text: { type: "string" }, by: { type: "string" } }, ["id", "space", "text", "by"]) }),
        run: (input, context) => place(context).messages.filter((message) => message.space === (input as { space: string }).space),
      },
      {
        // To-dos come with the calendar's own package; until then a loop over an AI step's list makes these (FAT-13).
        definition: definition("flowsfixture.todo.create", { act: "create", resource: "todos.todo" }, "command", "Makes a to-do in the test list, a stand-in for the to-dos of Calendar: a title, who does it, the day it is due and how urgent it is. Answers with the to-do's id.",
          shape({
            title: { type: "string", minLength: 1 }, owner: { type: ["string", "null"], description: "Who does it." }, due: { type: ["string", "null"], description: "The day it is due, as 2026-11-24." },
            priority: { type: "integer", minimum: 1, maximum: 3, description: "1 for urgent, 3 for whenever." },
          }, ["title"]), shape({ id: { type: "string" } }, ["id"])),
        run(input, context) {
          const { title, owner, due } = input as { title: string; owner?: string | null; due?: string | null };
          const todo: Todo = { id: randomUUID(), title, owner: owner ?? null, due: due ?? null, by: context.actor.id };
          place(context).todos.push(todo);
          return { id: todo.id };
        },
      },
      {
        definition: definition("flowsfixture.todo.list", { act: "read", resource: "todos.todo" }, "query", "Lists the to-dos of the test list, oldest first, each with its title, who does it, the day it is due and who made it. A stand-in for reading Calendar's to-dos.",
          shape({}, []), { type: "array", items: shape({ id: { type: "string" }, title: { type: "string" }, owner: { type: ["string", "null"] }, due: { type: ["string", "null"] }, by: { type: "string" } }, ["id", "title", "owner", "due", "by"]) }),
        run: (_input, context) => place(context).todos,
      },
    ];
    return { capabilities };
  },
};
