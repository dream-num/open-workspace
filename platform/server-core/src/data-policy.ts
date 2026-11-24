/*
 * Where an organization's data may go by whose machines it reaches (A2; design/models.md, section 4, step 2): the
 * kinds of data its policy keeps on connections marked private, that is on the company's own machines. The models
 * module asks it for every model a call would try, so that a fallback never takes the data out; outside connections
 * for flows (X6) were to follow "the same policy as models", and can ask it with the same setting.
 *
 * Where data may go by region is the other half, and is the region module's (REGION_POLICY, region.ts). A caller
 * asks both: this one for the kinds of data, that one for the region and the host.
 */

/**
 * The kinds of data a call can carry, as an administrator decides about them (decision 0054): messages people wrote
 * each other, documents, recordings of meetings and voice, what a person typed to an assistant, and file contents
 * read for an index.
 */
export const dataKinds = ["messages", "documents", "recordings", "typed", "files"] as const;
export type DataKind = (typeof dataKinds)[number];

/**
 * The organization's setting, declared by the models module: the kinds of data that go only to connections marked
 * private. Unset or empty, no kind is held back by this policy.
 */
export const PRIVATE_DATA_SETTING = "models.policy.privateData";

/** Where the data would go: a connection, with whether it runs on the company's own machines. */
export interface DataDestination { name: string; private: boolean }

/**
 * Why data of these kinds may not go to this destination by the organization's policy, or `undefined` when it may.
 * `kinds` undefined: what is sent was not said, so every kind the policy keeps private counts. A pure function: the
 * caller reads `PRIVATE_DATA_SETTING` for the organization and passes it.
 */
export function privateDataRefuses(kinds: readonly string[] | undefined, privateKinds: readonly string[] | undefined, destination: DataDestination): string | undefined {
  if (destination.private || !privateKinds?.length) return undefined;
  const held = kinds === undefined ? [...privateKinds] : privateKinds.filter((kind) => kinds.includes(kind));
  if (!held.length) return undefined;
  return `your organization keeps ${held.join(", ")} on its own servers, and ${destination.name} is not one of them.`;
}
