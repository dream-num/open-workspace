import assert from "node:assert/strict";
import { test } from "node:test";
import { currentPack, INTERFACE_CONTRACT, installPack, refusal, type InterfacePack } from "./interface.ts";

/* The interface pack's contract (U2): a pack built for another version of it is refused at start, with the reason. */

const pack = (contract: number): InterfacePack => ({
  id: "test", name: "Test", version: "1.0.0", contract, reference: "docs/ui/",
  tokens: { stylesheet: "tokens.css", contexts: { theme: ["light", "dark"] } },
});

test("a pack built for this contract is installed, and one built for another is refused with the reason", () => {
  const errors: unknown[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    assert.equal(currentPack(), undefined);
    assert.equal(refusal(pack(INTERFACE_CONTRACT)), undefined);
    assert.equal(installPack(pack(INTERFACE_CONTRACT + 1)), false);
    assert.equal(currentPack(), undefined, "the page keeps the platform's own frames");
    assert.deepEqual(errors, [`The interface pack "test" was built for contract ${INTERFACE_CONTRACT + 1}; this workspace offers contract ${INTERFACE_CONTRACT}.`]);
    const good = pack(INTERFACE_CONTRACT);
    assert.equal(installPack(good), true);
    assert.equal(currentPack(), good);
    assert.equal(refusal({ ...good, id: "" }), "An interface pack needs an id.");
  } finally {
    console.error = error;
  }
});
