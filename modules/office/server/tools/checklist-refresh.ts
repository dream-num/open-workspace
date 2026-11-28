import { isDeepStrictEqual } from "node:util";
import { CHANGED_ELSEWHERE } from "@open-workspace/core/files";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { setupStepChanged } from "@open-workspace/core/setup";
import { callerOf, type Documents, type FirstDayFiles } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Identity } from "@open-workspace/server-core/identity";
import type { Setup } from "@open-workspace/server-core/setup";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { unitTypes, type Collaboration } from "../collaboration.ts";
import { checklistRows } from "./checklist-rows.ts";
import { updateChecklist } from "./checklist-sheet.ts";
import { keepResources, withUniver } from "./headless.ts";
import { ofUnit, recorded } from "./session.ts";
import { openWorkbook, previewOf } from "./sheets.ts";

const refresh = "office.checklist.refresh";
const page = "office.checklist.enrollments";

export function liveChecklists(options: {
  files: FirstDayFiles; documents: Documents; collaboration?: Collaboration; tasks: Tasks; events?: Events; license: string;
  setup(): Setup | undefined; identity(): Identity | undefined;
}) {
  const { files, documents, collaboration, tasks, events, license } = options;
  if (collaboration && !collaboration.submitChecklist) return;
  async function reconcile(context: ExecutionContext, signal: AbortSignal) {
    const setup = options.setup();
    if (!setup) return;
    const caller = callerOf(context);
    const id = (await files.get(caller)).checklist;
    if (!id) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        let rows: string[][] = [];
        if (!await files.withPrivateChecklist(caller, id, async live => { rows = checklistRows(await setup.checklist(live)); })) return;
        const file = await documents.find(caller, id);
        if (!file) return;
        signal.throwIfAborted();
        const { snapshot, revision } = await (collaboration ?? documents).read(caller, id);
        await withUniver(license, { id, type: unitTypes.sheet }, async api => {
          const workbook = openWorkbook(api, id, file.name, snapshot);
          const { result, mutations } = await recorded(api, () => updateChecklist(api, workbook, rows));
          if (!result) return;
          const guard = (write: (scoped: Documents) => Promise<void>) => files.withPrivateChecklist(caller, id, async (live, scoped) => {
            if (!isDeepStrictEqual(rows, checklistRows(await setup.checklist(live)))) throw new WorkspaceError("conflict", "The setup steps changed.");
            signal.throwIfAborted();
            await write(scoped);
          });
          if (collaboration?.submitChecklist) {
            await collaboration.submitChecklist(caller, id, ofUnit(mutations, id), revision, rows, write => guard(() => write()));
          } else {
            const content = { snapshot: keepResources(workbook.save(), snapshot), preview: previewOf(workbook) };
            await guard(async scoped => { await scoped.save(caller, id, content, revision); });
          }
        });
        return;
      } catch (error) {
        if (isWorkspaceError(error) && ["forbidden", "not_found"].includes(error.code)) return;
        if (attempt === 2 || !(isWorkspaceError(error) && error.code === "conflict" || error instanceof Error && error.message === CHANGED_ELSEWHERE)) throw error;
      }
    }
  }

  tasks.define({
    kind: refresh, queue: "office-headless", maxAttempts: 2, description: "Reconciles one enrolled private setup checklist against its owner's current view.",
    async run(input: { owner?: string }, run) {
      if (!input.owner) return reconcile(run.context, run.signal);
      if (run.context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Only the setup event can select an enrolled checklist owner.");
      const deployment = await options.identity()?.isDeploymentAdministrator?.(input.owner);
      return reconcile({ ...run.context, actor: { id: input.owner, name: input.owner, kind: "person" }, scopes: deployment ? ["read", "write", "admin"] : ["read", "write"] }, run.signal);
    },
  });
  tasks.define({
    kind: page, queue: "office-headless", maxAttempts: 3, description: "Schedules one page of enrolled checklists after a setup step changed.",
    async run(input: { event: string; after?: string }, run) {
      if (run.context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Only setup events schedule enrolled checklists.");
      const owners = await files.owners(run.context.workspace, input.after);
      for (const owner of owners) {
        run.signal.throwIfAborted();
        await tasks.enqueue(refresh, { owner }, run.context, { idempotencyKey: JSON.stringify([input.event, owner]) });
      }
      const after = owners.at(-1);
      if (after) await tasks.enqueue(page, { event: input.event, after }, run.context, { idempotencyKey: JSON.stringify([input.event, after]) });
    },
  });
  events?.subscribe({
    name: "office.first-day-checklists", types: [setupStepChanged.type],
    async handle(event) {
      const context: ExecutionContext = { workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation",
        requestId: event.id, correlationId: event.correlationid, causationId: event.id };
      await tasks.enqueue(page, { event: event.id }, context, { idempotencyKey: event.id });
    },
  });
  return async (context: ExecutionContext) => {
    // An app can read the current sample set without starting an unattended change as its owner.
    if (context.actor.kind !== "person" || context.actor.agent || context.delegation || context.setup) return;
    const task = await tasks.enqueue(refresh, {}, context);
    return task.id;
  };
}
