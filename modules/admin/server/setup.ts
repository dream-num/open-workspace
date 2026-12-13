import type { FastifyInstance } from "fastify";
import { DEFAULT_WORKSPACE, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import {
  platformSteps, setupCapabilities, setupRoutes, setupStepChanged,
  type SetupState, type SetupStepDeclaration, type SetupStepState, type SetupStepView, type SetupView,
} from "@open-workspace/core/setup";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Identity } from "@open-workspace/server-core/identity";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Events } from "@open-workspace/server-core/events";
import type { ModuleManifest } from "@open-workspace/server-core/module";
import type { Setup, SetupProbes, SetupRepository, StoredSetupStep } from "@open-workspace/server-core/setup";

/*
 * The first set-up's states (FR1; ../DESIGN.md, "The set-up and what is left of it"). The steps are those the loaded
 * modules declare, less those shown only for kinds of model use nobody loaded declares. Each organization's state of
 * each is kept here; a module's own data may say a step is done (`SETUP_PROBES`), which holds over a stored to-do or
 * "later", and a dismissed step stays dismissed until it is put back.
 */

/** The administrator's step, whose being done is what lets anyone but the link's holder in. */
export const ADMINISTRATOR_STEP = platformSteps.administrator;

interface Declared { declaration: SetupStepDeclaration; module: string }

export function setupService(options: {
  repository: SetupRepository;
  modules: readonly ModuleManifest[];
  extraSteps?: readonly Declared[];
  probes?: SetupProbes;
  events?: Events;
  memberships?: Memberships;
  identity?(): Identity | undefined;
  now?: () => number;
}) {
  const { repository, events } = options;
  const now = options.now ?? Date.now;
  // The kinds of model use the loaded modules declare: a step shown only for some kinds needs one of them.
  const kinds = new Set(options.modules.flatMap((manifest) => (manifest.models ?? []).map((use) => use.kind as string)));
  const declared: Declared[] = [
    ...options.modules.flatMap((manifest) => (manifest.setup ?? []).map((declaration) => ({ declaration, module: manifest.id }))),
    ...(options.extraSteps ?? []),
  ]
    .filter(({ declaration }) => !declaration.useKinds?.length || declaration.useKinds.some((kind) => kinds.has(kind)))
    .sort((left, right) => left.declaration.order - right.declaration.order || left.declaration.id.localeCompare(right.declaration.id));
  const ids = new Set(declared.map(({ declaration }) => declaration.id));
  const known = (step: string, context?: ExecutionContext) => {
    const found = declared.find(({ declaration }) => declaration.id === step && (!declaration.deployment || !context || context.scopes.includes("admin")));
    if (!found) throw new WorkspaceError("not_found", `There is no set-up step ${step} here. admin.setup.get lists the steps of the installed modules.`);
    return found;
  };
  async function isDone(step: string, workspace: string, strict = false) {
    const result = options.probes?.of(step)?.(workspace);
    return (await (strict ? result : result?.catch(() => false))) ?? false;
  }

  async function view(workspace: string, deployment = true, strict = false): Promise<SetupView> {
    const stored = new Map((await repository.steps(workspace)).map((entry) => [entry.step, entry]));
    const states = new Map<string, { state: SetupStepState; entry?: StoredSetupStep }>();
    for (const { declaration } of declared) {
      const entry = stored.get(declaration.id);
      const state: SetupStepState = entry?.state === "dismissed" ? "dismissed" : await isDone(declaration.id, workspace, strict) ? "done" : entry?.state ?? "todo";
      states.set(declaration.id, { state, ...(entry ? { entry } : {}) });
    }
    // A step that is the deployment's to decide is its administrators' alone: an organization's owner does not see it.
    const steps = declared.filter(({ declaration }) => deployment || !declaration.deployment).map(({ declaration, module }): SetupStepView => {
      const { state, entry } = states.get(declaration.id)!;
      return {
        ...declaration, module, state,
        ...(entry && entry.state === state ? { changedAt: entry.changedAt, changedBy: entry.changedBy } : {}),
        // A step waits only for steps that are here and not done; one of a module that is not loaded is no condition.
        waitingFor: (declaration.after ?? []).filter((before) => ids.has(before) && states.get(before)!.state !== "done"),
      };
    });
    return { steps, left: steps.filter((step) => step.state !== "done" && step.state !== "dismissed").length };
  }

  async function change(context: ExecutionContext, step: string, state: StoredSetupStep["state"] | undefined) {
    await repository.atomically(async (store) => {
      if (state === "done") {
        const current = (await store.steps(context.workspace)).find((entry) => entry.step === step);
        if (current?.state === "dismissed" || current?.state === "done") return;
      }
      if (state) await store.put({ workspace: context.workspace, step, state, changedAt: now(), changedBy: { id: context.actor.id, name: context.actor.name } });
      else await store.remove(context.workspace, step);
      await events?.publish(context, setupStepChanged.type, { step, state: state ?? "todo" }, { subject: step });
    });
    return (await view(context.workspace)).steps.find((entry) => entry.id === step)!;
  }

  const administering = (context: ExecutionContext) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators set it up.");
  };
  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

  const capabilities: Capability[] = [
    capability<Record<string, never>>(setupCapabilities.get, async (_input, context) => {
      // The set-up's own session reads the list it is going through, before its person belongs anywhere (FR1).
      if (!context.setup) administering(context);
      return view(context.workspace, context.scopes.includes("admin"));
    }),
    capability<{ step: string }>(setupCapabilities.defer, async ({ step }, context) => {
      administering(context);
      if (known(step, context).declaration.required) throw new WorkspaceError("precondition_failed", "This step cannot wait: nobody gets into the workspace until it is done.");
      return change(context, step, "later");
    }),
    capability<{ step: string }>(setupCapabilities.dismiss, async ({ step }, context) => {
      administering(context);
      if (known(step, context).declaration.required) throw new WorkspaceError("precondition_failed", "This step cannot be dismissed: nobody gets into the workspace until it is done.");
      return change(context, step, "dismissed");
    }),
    capability<{ step: string }>(setupCapabilities.reopen, async ({ step }, context) => {
      administering(context);
      known(step, context);
      return change(context, step, undefined);
    }),
  ];

  const setup: Setup = {
    async done(context, step) {
      if (!ids.has(step)) return;
      await change(context, step, "done");
    },
    view: (context) => view(context.workspace, context.scopes.includes("admin")),
    async checklist(context, authorizePublication) {
      if (context.actor.kind !== "person" || context.setup || (!authorizePublication && (context.actor.agent || context.delegation))) {
        throw new WorkspaceError("forbidden", "Only the signed-in administrator's own checklist may receive setup steps.");
      }
      const identity = options.identity?.();
      let role: WorkspaceRole | undefined;
      let scopes = context.scopes;
      let delegation = context.delegation;
      if (delegation) {
        const principal = await identity?.delegation?.(delegation.grant, context.actor, delegation.trust);
        if (!principal?.workspace || principal.workspace.id !== context.workspace || principal.user.id !== context.actor.id
          || principal.kind !== "person" || principal.via?.client !== delegation.client || principal.via.grant !== delegation.grant) {
          throw new WorkspaceError("forbidden", "The app no longer has this person's grant.");
        }
        // An app can only administer through the original grant, including after the person's promotion.
        const administer = delegation.administer && principal.via.administer;
        role = administer ? principal.workspace.role : "member";
        scopes = scopes.filter(scope => principal.scopes.includes(scope) && (scope !== "admin" || administer));
        delegation = { ...principal.via, administer, ...(delegation.task && { task: delegation.task }) };
      } else {
        role = (await options.memberships?.of(context.actor.id))?.find(org => org.id === context.workspace)?.role;
      }
      const deployment = scopes.includes("admin") && await identity?.isDeploymentAdministrator?.(context.actor.id) === true;
      if (!scopes.includes("read") || !role || (!administers(role) && !deployment)) throw new WorkspaceError("forbidden", "Only the organization's administrators set it up.");
      await authorizePublication?.({ ...context, role, scopes: deployment ? scopes : scopes.filter(scope => scope !== "admin"), delegation });
      return view(context.workspace, deployment, true);
    },
  };

  /** What a page is told before anyone signed in: whether the administrator exists, and until then the steps. */
  function serve(app: FastifyInstance) {
    app.get(setupRoutes.state, {
      schema: { summary: "Where the first set-up stands, before signing in", tags: ["admin"], description: "Whether the first administrator exists and, until then, the steps of the installed modules without their states." },
    }, async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      const administrator = !ids.has(ADMINISTRATOR_STEP) || await isDone(ADMINISTRATOR_STEP, DEFAULT_WORKSPACE);
      const answer: SetupState = administrator ? { administrator } : {
        administrator, steps: declared.map(({ declaration: { id, order, title, description, required } }) => ({ id, order, title, description, ...(required ? { required } : {}) })),
      };
      return answer;
    });
  }

  return { setup, capabilities, serve };
}
