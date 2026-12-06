import { PRIVILEGE_ID_PATTERN } from "@open-workspace/core/admin-roles";
import { EVENT_TYPE } from "@open-workspace/core/event";
import { declarationProblems } from "@open-workspace/core/ontology";
import { dataKinds } from "./data-policy.ts";
import { agentMeters, MODEL_USE_ID, modelKinds, modelNeeds, modelRuns } from "./models.ts";
import type { ServerModule } from "./module.ts";

/**
 * What is wrong in the manifests of the modules a server has, loaded or not: a setting, an event or a use of a model
 * outside the module's own name, an event type of the wrong form or declared twice, data that is not described as an
 * object, a use of a kind or with a need nobody knows, a use in no AI feature or in two, a use of a feature that does not say what it sends, a feature that does not say when it runs, a declaration for the knowledge graph the ontology refuses, a planned module that offers services. The server does not start while there is any (EXT-03). What depends on
 * which modules are loaded (missing services, circles) is the host's to check (host.ts).
 */
export function manifestProblems(modules: Pick<ServerModule, "manifest">[]): string[] {
  const problems: string[] = [];
  const types = new Set<string>();
  const uses = new Set<string>();
  const privileges = new Map<string, string>();
  for (const { manifest } of modules) {
    const own = (name: string) => name.startsWith(`${manifest.id}.`);
    if (!/^[a-z][a-z0-9]*$/.test(manifest.id)) problems.push(`${manifest.id}: a module's id is lower-case letters and digits.`);
    for (const definition of manifest.configuration ?? []) {
      if (!own(definition.key)) problems.push(`${manifest.id} declares the setting ${definition.key}, which does not start with its id.`);
    }
    for (const event of manifest.events ?? []) {
      if (!EVENT_TYPE.test(event.type)) problems.push(`${manifest.id} declares the event ${event.type}, which is not <module>.<noun>.<verb> in lower case.`);
      else if (!own(event.type)) problems.push(`${manifest.id} declares the event ${event.type}, which does not start with its id.`);
      if (!Number.isInteger(event.version) || event.version < 1) problems.push(`${manifest.id}: the event ${event.type} needs a version, a whole number from 1.`);
      if (event.data?.type !== "object") problems.push(`${manifest.id}: the data of the event ${event.type} is described as an object.`);
      if (!event.description?.trim()) problems.push(`${manifest.id}: the event ${event.type} says what happened in its description.`);
      if (event.audience === "actor" && (!event.resource || !event.flowSubjectRead)) {
        problems.push(`${manifest.id}: the private event ${event.type} needs a resource and Flow subject read checks.`);
      }
      if (event.attention) {
        const { people, read } = event.attention;
        const fields = event.data?.properties ?? {};
        const fieldName = (name: unknown) => typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(name);
        const currentPeople = read?.people;
        if (!event.resource || !Array.isArray(people) || !people.length || people.some(field => typeof field !== "string" || !Object.hasOwn(fields, field))
          || !read || typeof read.capability !== "string" || !own(read.capability) || !EVENT_TYPE.test(read.capability)
          || !fieldName(read.argument) || (currentPeople !== undefined && (!Array.isArray(currentPeople) || !currentPeople.length || !currentPeople.every(fieldName))))
          problems.push(`${manifest.id}: attention for ${event.type} needs a resource, declared person fields and a source reader in the module.`);
      }
      // Only a module's own types can collide: another's name is wrong already.
      if (!own(event.type)) continue;
      if (types.has(event.type)) problems.push(`${manifest.id} declares the event ${event.type} twice.`);
      types.add(event.type);
    }
    for (const use of manifest.models ?? []) {
      if (!MODEL_USE_ID.test(use.id)) problems.push(`${manifest.id} declares the use of a model ${use.id}, which is not <module>.<name>.`);
      else if (!own(use.id)) problems.push(`${manifest.id} declares the use of a model ${use.id}, which does not start with its id.`);
      if (!modelKinds.includes(use.kind)) problems.push(`${manifest.id}: the use ${use.id} is of the kind ${use.kind}, which is not one of ${modelKinds.join(", ")}.`);
      if (use.privateConnectionSetting !== undefined) {
        const setting = manifest.configuration?.find(entry => entry.key === use.privateConnectionSetting);
        if ((use.kind !== "embedding" && use.kind !== "chat") || !setting || setting.type !== "boolean" || !setting.scopes.includes("organization")) {
          problems.push(`${manifest.id}: the private connection setting of ${use.id} must be its own organization boolean for an embedding or chat use.`);
        }
      }
      for (const kind of use.sends ?? []) {
        if (!(dataKinds as readonly string[]).includes(kind)) problems.push(`${manifest.id}: the use ${use.id} sends ${kind}, which is not one of ${dataKinds.join(", ")}.`);
      }
      for (const need of use.needs ?? []) {
        if (!modelNeeds.includes(need)) problems.push(`${manifest.id}: the use ${use.id} needs ${need}, which is not one of ${modelNeeds.join(", ")}.`);
      }
      if (!use.label?.trim() || !use.description?.trim()) problems.push(`${manifest.id}: the use ${use.id} says what it is for in its label and its description.`);
      if (!own(use.id)) continue;
      if (uses.has(use.id)) problems.push(`${manifest.id} declares the use ${use.id} twice.`);
      uses.add(use.id);
    }
    // Its AI features (decision 0054): every use in exactly one. What a feature sends is what its uses send (A2's
    // `sends`), so each of its uses says it; the feature says when it runs.
    const grouped = new Map<string, string>();
    const features = new Set<string>();
    for (const feature of manifest.aiFeatures ?? []) {
      if (!MODEL_USE_ID.test(feature.id)) problems.push(`${manifest.id} declares the AI feature ${feature.id}, which is not <module>.<name>.`);
      else if (!own(feature.id)) problems.push(`${manifest.id} declares the AI feature ${feature.id}, which does not start with its id.`);
      else if (features.has(feature.id)) problems.push(`${manifest.id} declares the AI feature ${feature.id} twice.`);
      features.add(feature.id);
      if (!feature.name?.trim() || !feature.description?.trim()) problems.push(`${manifest.id}: the AI feature ${feature.id} says what it does in its name and its description.`);
      if (!feature.uses?.length) problems.push(`${manifest.id}: the AI feature ${feature.id} names the uses it is made of.`);
      for (const use of feature.uses ?? []) {
        if (!(manifest.models ?? []).some((declared) => declared.id === use)) problems.push(`${manifest.id}: the AI feature ${feature.id} names the use ${use}, which the module does not declare.`);
        else if (grouped.has(use)) problems.push(`${manifest.id}: the use ${use} belongs to both ${grouped.get(use)} and ${feature.id}.`);
        else grouped.set(use, feature.id);
      }
      for (const use of feature.uses ?? []) {
        const declared = (manifest.models ?? []).find((entry) => entry.id === use);
        if (declared && !declared.sends?.length) problems.push(`${manifest.id}: the use ${use} of the AI feature ${feature.id} says what it sends.`);
      }
      if (!modelRuns.includes(feature.runs)) problems.push(`${manifest.id}: the AI feature ${feature.id} runs ${feature.runs}, which is not one of ${modelRuns.join(", ")}.`);
      if (feature.runs === "itself" && feature.proposed) problems.push(`${manifest.id}: the AI feature ${feature.id} runs by itself, so the quick set-up never proposes it ticked.`);
      if (feature.meter !== undefined && !agentMeters.includes(feature.meter)) problems.push(`${manifest.id}: the AI feature ${feature.id} is metered as ${feature.meter}, which is not one of ${agentMeters.join(", ")}.`);
    }
    for (const use of new Set((manifest.models ?? []).map((declared) => declared.id))) {
      if (own(use) && !grouped.has(use)) problems.push(`${manifest.id}: the use ${use} belongs to none of its AI features.`);
    }
    // Its steps of the first set-up (FR1): its own ids, done by capabilities, after steps that exist somewhere.
    const steps = new Set<string>();
    for (const step of manifest.setup ?? []) {
      if (!MODEL_USE_ID.test(step.id)) problems.push(`${manifest.id} declares the set-up step ${step.id}, which is not <module>.<name>.`);
      else if (!own(step.id)) problems.push(`${manifest.id} declares the set-up step ${step.id}, which does not start with its id.`);
      else if (steps.has(step.id)) problems.push(`${manifest.id} declares the set-up step ${step.id} twice.`);
      steps.add(step.id);
      if (!Number.isFinite(step.order)) problems.push(`${manifest.id}: the set-up step ${step.id} needs an order.`);
      if (!step.title?.trim() || !step.description?.trim()) problems.push(`${manifest.id}: the set-up step ${step.id} says what it decides in its title and its description.`);
      if (!step.capabilities?.length) problems.push(`${manifest.id}: the set-up step ${step.id} names the capabilities that do it.`);
      for (const kind of step.useKinds ?? []) {
        if (!(modelKinds as readonly string[]).includes(kind)) problems.push(`${manifest.id}: the set-up step ${step.id} is shown for uses of the kind ${kind}, which is not one of ${modelKinds.join(", ")}.`);
      }
      if (step.required && step.after?.length) problems.push(`${manifest.id}: the set-up step ${step.id} is required, so it waits for no other step.`);
    }
    // Administrative privileges declared by this module (BP57; ROL-BP-001).
    for (const privilege of manifest.privileges ?? []) {
      if (!PRIVILEGE_ID_PATTERN.test(privilege.id)) {
        problems.push(`${manifest.id} declares the privilege ${privilege.id}, which is not a valid dotted identifier.`);
      } else if (privileges.has(privilege.id)) {
        problems.push(`${manifest.id} declares the privilege ${privilege.id}, which is already declared by ${privileges.get(privilege.id)}.`);
      } else {
        privileges.set(privilege.id, manifest.id);
      }
      if (!privilege.description?.trim()) problems.push(`${manifest.id}: the privilege ${privilege.id} needs a description.`);
      if (!Array.isArray(privilege.acts) || !privilege.acts.length) problems.push(`${manifest.id}: the privilege ${privilege.id} names at least one act.`);
      if (!Array.isArray(privilege.resourceKinds) || !privilege.resourceKinds.length) problems.push(`${manifest.id}: the privilege ${privilege.id} names at least one resource kind.`);
      if (typeof privilege.departmentScopable !== "boolean") problems.push(`${manifest.id}: the privilege ${privilege.id} declares whether it is departmentScopable.`);
    }
    // What a module declares for the knowledge graph (KNO-011), by the ontology's own rules.
    if (manifest.knowledge) problems.push(...declarationProblems(manifest.id, manifest.knowledge, manifest.events ?? []).map(problem => problem + "."));
    if (manifest.state === "planned" && manifest.provides?.length) problems.push(`${manifest.id} is planned and provides services, which nothing would start.`);
  }
  // A step waits only for steps some module declares, loaded or not (FR1).
  const declared = new Set(modules.flatMap(({ manifest }) => (manifest.setup ?? []).map((step) => step.id)));
  for (const { manifest } of modules) {
    for (const step of manifest.setup ?? []) {
      for (const before of step.after ?? []) if (!declared.has(before)) problems.push(`${manifest.id}: the set-up step ${step.id} waits for ${before}, which no module declares.`);
    }
  }
  return problems;
}
