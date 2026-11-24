import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { PROVIDER_ID, type DriveProvider } from "./index.ts";

/*
 * What every `DriveProvider` must do, as tests (CON-04). Each connector runs them against its source or a stand-in of
 * it, and says what it has there: someone whose identity at the source is bound, someone whose is not, a file the
 * first may read, one they may see and not read, and the path of a file that is someone else's. A connector that is
 * replaced runs them again; what it does beyond them, it tests itself.
 */

export interface ProviderFixture {
  provider: DriveProvider;
  /** A caller whose identity at the source is bound, and the account that is. */
  bound: ExecutionContext;
  account: string;
  /** A member of the same organization with no identity bound. */
  unbound: ExecutionContext;
  /** A file the bound caller may read, with its content as text. */
  readable: { path: string; text: string };
  /** A file the bound caller sees at the source and may not read. */
  unreadable: { path: string };
  /** Where a file of another account lies, as that account would name it. */
  foreign: { path: string };
}

const codeOf = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return (error as { code?: string }).code ?? "thrown"; }
  return undefined;
};
async function textOf(bytes: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const chunk of bytes) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export function driveProviderContract(name: string, make: () => ProviderFixture | Promise<ProviderFixture>) {
  test(`${name}: it says what it supports, and reads as the bound person alone`, async () => {
    const { provider, bound, account, unbound, readable } = await make();
    assert.match(provider.id, PROVIDER_ID);
    assert.ok(provider.name);
    for (const [ability, supported] of Object.entries(provider.supports)) assert.equal(typeof supported, "boolean", ability);
    assert.equal(provider.supports.read, true);
    assert.equal((await provider.identity(bound))?.account, account);
    // Without a binding there is no identity, and no call reaches the source in anyone's name.
    assert.equal(await provider.identity(unbound), undefined);
    for (const call of [provider.list({ path: "" }, unbound), provider.stat({ path: readable.path }, unbound), provider.open({ path: readable.path }, unbound, { limit: 1 << 20 })]) {
      assert.ok(await codeOf(call), "a caller without an identity at the source is refused");
    }
    // The workspace acting for nobody has nobody's identity.
    const system: ExecutionContext = { ...bound, actor: { ...bound.actor, kind: "system" } };
    assert.equal(await provider.identity(system), undefined);
    assert.ok(await codeOf(provider.stat({ path: readable.path }, system)));
  });

  test(`${name}: a readable file opens with the source's id, version and answer about access`, async () => {
    const { provider, bound, readable } = await make();
    const entry = await provider.stat({ path: readable.path }, bound);
    assert.ok(entry.ref.id);
    assert.equal(entry.container, false);
    assert.equal(entry.allowed.read, true);
    const opened = await provider.open(entry.ref, bound, { limit: 1 << 20 });
    assert.equal(opened.entry.ref.id, entry.ref.id);
    assert.equal(opened.entry.allowed.read, true);
    assert.equal(await textOf(opened.bytes), readable.text);
    // The id is the file's identity: the same path with another id is another file, and is not opened.
    assert.equal(await codeOf(provider.stat({ id: `${entry.ref.id}-other`, path: readable.path }, bound)), "conflict");
    assert.equal(await codeOf(provider.open({ id: `${entry.ref.id}-other`, path: readable.path }, bound, { limit: 1 << 20 })), "conflict");
    // More bytes than the caller takes are not handed over.
    const limited = await provider.open(entry.ref, bound, { limit: Math.max(0, Buffer.byteLength(readable.text) - 1) }).then(({ bytes }) => textOf(bytes)).catch(() => undefined);
    assert.equal(limited, undefined);
  });

  test(`${name}: what the source does not let the person read does not open, and nobody else's file is reached`, async () => {
    const { provider, bound, unreadable, foreign } = await make();
    assert.equal((await provider.stat({ path: unreadable.path }, bound)).allowed.read, false);
    assert.equal(await codeOf(provider.open({ path: unreadable.path }, bound, { limit: 1 << 20 })), "forbidden");
    assert.ok(await codeOf(provider.stat({ path: foreign.path }, bound)));
    assert.ok(await codeOf(provider.open({ path: foreign.path }, bound, { limit: 1 << 20 })));
    for (const climbing of [`../${foreign.path}`, `x/../../${foreign.path}`]) assert.ok(await codeOf(provider.stat({ path: climbing }, bound)), climbing);
  });
}
