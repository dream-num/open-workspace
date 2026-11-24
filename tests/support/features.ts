/*
 * AI features in the browser tests (A6, decision 0054). A kind's default is only what Admin proposes: a test about
 * something else that needs a model connects the stand-in, sets a default, and turns the features on with it.
 */

/** A capability call that answers with its body, and fails the test when it is refused. */
type Call = (id: string, input: object) => Promise<unknown>;
interface Listed {
  defaults: { kind: string; model?: { connection: string; model: string } }[];
  features: { id: string; version: number; uses: { id: string; kind: string; enabled: boolean }[] }[];
}

/**
 * Turns on, for the caller's organization, every AI feature each of whose uses has a default of its kind (or only those
 * named), with those defaults. A feature that is on already is confirmed again with them, so that a test never keeps a
 * model of a connection another test removed.
 */
export async function turnOnWithDefaults(call: Call, only?: string[]) {
  const { defaults, features } = await call("models.feature.list", {}) as Listed;
  const of = (kind: string) => defaults.find((entry) => entry.kind === kind)?.model;
  const turned: string[] = [];
  for (const feature of features) {
    if (only && !only.includes(feature.id)) continue;
    const uses = feature.uses.filter((use) => use.enabled);
    if (!uses.length || !uses.every((use) => of(use.kind))) continue;
    await call("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: uses.map((use) => ({ use: use.id, model: of(use.kind) })) });
    turned.push(feature.id);
  }
  return turned;
}

/** Turns these features off for the caller's organization, where they are on. */
export async function turnOff(call: Call, ids: string[]) {
  const { features } = await call("models.feature.list", {}) as Listed & { features: { enabled?: boolean }[] };
  for (const feature of features as (Listed["features"][number] & { enabled: boolean })[]) {
    if (ids.includes(feature.id) && feature.enabled) await call("models.feature.disable", { feature: feature.id, expectedVersion: feature.version });
  }
}
