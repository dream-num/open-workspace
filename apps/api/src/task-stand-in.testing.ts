import type { ServerModule, Token } from "@open-workspace/server-core/module";
import { MENTION_TASK_RECORD, TASK_BEARER } from "@open-workspace/server-core/task-credentials";

/*
 * Tests that stand in for a port with a module of their own take the port away from the module that provides it in
 * the composed server: its manifest stops offering it and what it would provide is dropped. Everything else of that
 * module runs as it is. The pipeline's tests of a task's reach (#470) stand in for the task and its bearer, which
 * Identity and Automation provide (AP6, step 2b); the real providers are tested by the mention tasks' own tests.
 */
export function withoutProviders(...ports: Token<unknown>[]) {
  const keys = new Set(ports.map(port => port.key));
  return (modules: readonly ServerModule[]): ServerModule[] => modules.map(module => {
    const provides = module.manifest.provides ?? [];
    if (!provides.some(entry => keys.has(entry.key))) return module;
    return {
      ...module,
      manifest: { ...module.manifest, provides: provides.filter(entry => !keys.has(entry.key)) },
      start: (context, services) => module.start(context, {
        ...services,
        provide(wanted, service) { if (!keys.has(wanted.key)) services.provide(wanted, service); },
      }),
    };
  });
}

/** The task's bearer and its record, for the tests that stand in for both. */
export const withoutTaskProviders = withoutProviders(TASK_BEARER, MENTION_TASK_RECORD);
