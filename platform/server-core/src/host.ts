import { PLATFORM_API, type HostContext, type RunningModule, type ServerContext, type ServerModule, type Services, type Token } from "./module.ts";

/*
 * Starting the modules: the checks before anything starts, the order, and closing (DI-02). The server entry
 * binds what is not a module's to offer, such as the repositories the database layer answers, and lists the
 * modules the deployment loads. Each module gets the services its manifest names and no others.
 */

/** What stops the server before a module starts: every reason at once. */
export class ModuleError extends Error {}

/** The services the server entry binds itself, each once. */
export class Bindings {
  readonly #values = new Map<string, { token: Token<unknown>; value: unknown }>();
  bind<T>(token: Token<T>, value: T) {
    if (this.#values.has(token.key)) throw new ModuleError(`${token.description} (${token.key}) is bound twice.`);
    this.#values.set(token.key, { token, value });
    return this;
  }
  has(token: Token<unknown>) { return this.#values.has(token.key); }
  get<T>(token: Token<T>): T | undefined { return this.#values.get(token.key)?.value as T | undefined; }
}

export interface StartedModule { module: ServerModule; running: RunningModule }

export interface Host {
  /** The modules that started, in the order they started. */
  started: StartedModule[];
  /** A service, from the bindings or from the module that provides it. */
  find<T>(token: Token<T>): T | undefined;
  /** Closes the modules in the reverse of the order they started in. */
  close(): Promise<void>;
}

/** The order the modules start in, or the reasons they cannot start at all. `needs` are what the host itself requires. */
export function plan(modules: ServerModule[], bindings: Bindings, needs: Token<unknown>[] = []): ServerModule[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const providers = new Map<string, ServerModule>();
  for (const module of modules) {
    const { id, platform, provides = [] } = module.manifest;
    if (seen.has(id)) problems.push(`${id}: two modules have this id`);
    seen.add(id);
    if (platform !== PLATFORM_API) problems.push(`${id}: built for version ${platform} of the module contract, and this server has version ${PLATFORM_API}`);
    for (const offered of provides) {
      if (bindings.has(offered)) problems.push(`${id}: provides ${offered.description} (${offered.key}), which the server entry binds already`);
      const other = providers.get(offered.key);
      if (other) problems.push(`${id}: provides ${offered.description} (${offered.key}), which ${other.manifest.id} provides too`);
      providers.set(offered.key, module);
    }
  }
  const missing = (wanted: Token<unknown>) => !bindings.has(wanted) && !providers.has(wanted.key);
  for (const wanted of needs) if (missing(wanted)) problems.push(`the server needs ${wanted.description} (${wanted.key}), and nothing provides it`);
  for (const module of modules) {
    for (const wanted of module.manifest.requires ?? []) {
      if (missing(wanted)) problems.push(`${module.manifest.id}: needs ${wanted.description} (${wanted.key}), and no module that is loaded provides it`);
    }
  }
  // What a module needs from others decides the order; the order of the list decides the rest.
  const order: ServerModule[] = [];
  const state = new Map<string, "open" | "done">();
  const visit = (module: ServerModule, path: string[]) => {
    const { id } = module.manifest;
    if (state.get(id) === "done") return;
    if (state.get(id) === "open") { problems.push(`modules that need each other: ${[...path.slice(path.indexOf(id)), id].join(" -> ")}`); return; }
    state.set(id, "open");
    const atStart = module.manifest.optional?.filter((wanted) => wanted.lookup !== "on-use") ?? [];
    for (const wanted of [...module.manifest.requires ?? [], ...atStart]) {
      const provider = providers.get(wanted.key);
      if (provider && provider !== module) visit(provider, [...path, id]);
    }
    state.set(id, "done");
    order.push(module);
  };
  for (const module of modules) visit(module, []);
  if (problems.length) throw new ModuleError(`The modules cannot start:\n  ${problems.join("\n  ")}`);
  return order;
}

/** Checks the manifests, then starts the modules in order. A module that fails to start closes the ones before it. */
export async function startModules(modules: ServerModule[], bindings: Bindings, context: ServerContext, needs: Token<unknown>[] = []): Promise<Host> {
  const order = plan(modules, bindings, needs);
  const manifests = order.map((module) => module.manifest);
  const provided = new Map<string, unknown>();
  const started: StartedModule[] = [];
  const find = <T>(wanted: Token<T>): T | undefined => (bindings.has(wanted) ? bindings.get(wanted) : provided.get(wanted.key)) as T | undefined;
  const close = async () => {
    for (const { running } of [...started].reverse()) await running.close?.();
  };
  try {
    for (const module of order) {
      const { id, requires = [], optional = [], provides = [] } = module.manifest;
      const names = (tokens: Token<unknown>[]) => new Set(tokens.map((entry) => entry.key));
      const required = names(requires), optionals = names(optional), offered = names(provides);
      const services: Services = {
        get(wanted) {
          if (!required.has(wanted.key)) throw new ModuleError(`${id} asks for ${wanted.description} (${wanted.key}), which its manifest does not require`);
          return find(wanted) as never;
        },
        find(wanted) {
          if (!optionals.has(wanted.key) && !required.has(wanted.key)) throw new ModuleError(`${id} asks for ${wanted.description} (${wanted.key}), which its manifest does not name`);
          return find(wanted);
        },
        provide(wanted, service) {
          if (!offered.has(wanted.key)) throw new ModuleError(`${id} provides ${wanted.description} (${wanted.key}), which its manifest does not say it provides`);
          provided.set(wanted.key, service);
        },
      };
      // Each module is handed a context of its own, whose guards refuse its routes where an organization turned it off.
      const own = "of" in context ? (context as HostContext).of(id) : context;
      const running = await module.start({ ...own, modules: manifests }, services);
      started.push({ module, running });
      const owed = provides.filter((entry) => !provided.has(entry.key));
      if (owed.length) throw new ModuleError(`${id} started without providing ${owed.map((entry) => `${entry.description} (${entry.key})`).join(", ")}`);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { started, find, close };
}
