import type { HeadlessUniverFactory } from "@univer-cli/headless-univer";
import { IPermissionService, type UniverInstanceType } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";

/*
 * Univer without a page: the same models and the same Facade the editors use, running in this process. It
 * is how a program's request ("put these rows in that sheet") becomes a change to a saved file. The
 * composition is the SDK's standard one for Node, @univer-cli/headless-univer, which registers every kind of
 * document and computes formulas with the Rust engine.
 *
 * The packages are large, so they load with the first request that needs them. Each piece of work gets a
 * Univer of its own and lets go of it when done, and the pieces run one after another: a tool call is short,
 * and two of them never read and write the same file at once.
 */

interface Runtime { create: HeadlessUniverFactory; facade(univer: Awaited<ReturnType<HeadlessUniverFactory>>): FUniver }

async function prepareLinuxFormulaBinding() {
  if (process.platform !== "linux" || process.env.UNIVER_NODE_SDK_RUNTIME_DIR_OVERRIDE !== undefined) return;
  const report = process.report;
  if (!("excludeNetwork" in report)) return;
  const { loadNativeBinding } = await import("@univerjs-pro/engine-formula-rust");
  const previous = report.excludeNetwork;
  try {
    // The SDK synchronously selects the glibc or musl binary from the report header. Resolving interface
    // addresses for that report can block the worker past its lease. Restore the setting before yielding.
    report.excludeNetwork = true;
    return loadNativeBinding();
  } finally { report.excludeNetwork = previous; }
}

let loading: Promise<Runtime> | undefined;
const runtime = (license: string) => loading ??= import("@univer-cli/headless-univer")
  .then(async ({ createStandardHeadlessUniverFactory, createStandardHeadlessUniverFacade }): Promise<Runtime> => {
    await prepareLinuxFormulaBinding();
    return { create: createStandardHeadlessUniverFactory({ license }), facade: createStandardHeadlessUniverFacade };
  })
  .catch((error: unknown) => {
    loading = undefined;
    // A server whose packages predate these tools still starts; it says what is missing when one is called.
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") throw new Error("The packages for working on documents are not installed. Run `pnpm install` and start the server again.");
    throw error;
  });

let queue: Promise<unknown> = Promise.resolve();
const turns = new Map<string, Promise<void>>();

/** Hold the file's turn from read through commit. Only the SDK work needs the
 * process-wide turn. Never let an earlier completion remove a newer waiter. */
export async function withUnitTurn<T>(id: string, work: (open: typeof inEditor) => Promise<T>): Promise<T> {
  const previous = turns.get(id);
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  turns.set(id, promise);
  try {
    await previous;
    return await work(inEditor);
  } finally {
    release();
    if (turns.get(id) === promise) turns.delete(id);
  }
}

export function withUniver<T>(license: string, unit: { id: string; type: UniverInstanceType; keepNativePermissions?: boolean }, work: (api: FUniver) => T | Promise<T>): Promise<T> {
  return withUnitTurn(unit.id, open => open(license, unit, work));
}

/** A single Facade owns the process until disposal, even for different files. */
function inEditor<T>(license: string, unit: { id: string; type: UniverInstanceType; keepNativePermissions?: boolean }, work: (api: FUniver) => T | Promise<T>): Promise<T> {
  const run = async () => {
    const { create, facade } = await runtime(license);
    const univer = await create({ unitId: unit.id, unitType: unit.type });
    // What a program may change is the server's to decide, not this editor's (PP1, decision 0095): a protected part the
    // caller may not change refuses the change when it is submitted, with the reason. Here every permission point stays
    // open, so that the change is recorded and refused there, never silently dropped.
    const permissions = univer.__getInjector().get(IPermissionService);
    // Approval reporting sets and verifies the native record lock inside this session.
    const open = unit.keepNativePermissions ? undefined : permissions.permissionPointUpdate$.subscribe((point) => { if (point.value === false) permissions.updatePermissionPoint(point.id, true); });
    try { return await work(facade(univer)); } finally { open?.unsubscribe(); univer.dispose(); }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/**
 * A plugin stores what it knows of a document as a named resource in the snapshot, and saving collects the
 * resources of the plugins that are registered. One the page has and this composition does not would be
 * dropped by a save here; it is carried over as it was instead.
 */
export function keepResources<S extends object>(saved: S, before: unknown): S {
  type Resource = { name: string };
  const now = (saved as { resources?: Resource[] }).resources ?? [];
  const lost = ((before as { resources?: Resource[] } | undefined)?.resources ?? []).filter((old) => !now.some((kept) => kept.name === old.name));
  return lost.length ? { ...saved, resources: [...now, ...lost] } : saved;
}
