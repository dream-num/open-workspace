import assert from "node:assert/strict";
import { test } from "node:test";
import { currentPack, INTERFACE_CONTRACT, installPack, loadSkinPart, refusal, type InterfacePack } from "./interface.ts";

/* The interface pack's contract (U2): a pack built for another version of it is refused at start, with the reason. */

const pack = (contract: number, extra: Partial<InterfacePack> = {}): InterfacePack => ({
  id: "test", name: "Test", version: "1.0.0", contract, reference: "docs/ui/",
  tokens: { stylesheet: "tokens.css", contexts: { theme: ["light", "dark"] } },
  ...extra,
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

test("skin parts load lazily once per pack, catch up after installPack, and retry after failure", async () => {
  const loaded: string[] = [];
  let failOnce = true;
  const errors: unknown[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    // Request a part before a pack with parts is installed; installing the pack loads it immediately.
    await loadSkinPart("panels");
    const withParts = pack(INTERFACE_CONTRACT, {
      id: "with-parts",
      skin: {
        stylesheets: ["skin/shell.css"],
        parts: {
          panels: async () => { loaded.push("panels"); },
          editor: async () => { loaded.push("editor"); },
          sharing: async () => {
            if (failOnce) { failOnce = false; throw new Error("network"); }
            loaded.push("sharing");
          },
        },
      },
    });
    assert.equal(installPack(withParts), true);
    await loadSkinPart("panels");
    await loadSkinPart("editor");
    await loadSkinPart("editor");
    await loadSkinPart("people");
    assert.deepEqual(loaded, ["panels", "editor"], "each requested part loads once per pack and absent parts resolve");

    await loadSkinPart("sharing");
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /could not load skin part "sharing"/);
    await loadSkinPart("sharing");
    assert.deepEqual(loaded, ["panels", "editor", "sharing"], "a failed skin part is retried on the next request");
  } finally {
    console.error = error;
  }
});
