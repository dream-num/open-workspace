import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  INTERFACE_CONTRACT,
  installPack,
  presentationValue,
  refusal,
  registerInstalledPacks,
  registerPresentationOption,
  resetInterfaceForTests,
  type InterfacePack,
  type PackDescriptor,
} from "./interface.ts";
import { loadAndInstallPack, resolveInstalledPackId } from "./boot.ts";

afterEach(() => resetInterfaceForTests());

function makePack(overrides: Partial<InterfacePack> = {}): InterfacePack {
  return {
    id: "sample",
    name: "Sample",
    version: "1.0.0",
    contract: INTERFACE_CONTRACT,
    reference: "docs/ui/",
    tokens: { stylesheet: "tokens.css", contexts: { theme: ["light", "dark"] } },
    ...overrides,
  };
}

function makeDescriptor(id: string, load: () => Promise<{ pack: InterfacePack }>): PackDescriptor {
  return {
    id,
    name: id,
    description: `${id} pack`,
    defaultPalette: "default",
    palettes: [{ id: "default", label: "Default", swatch: "#0b57d0" }],
    themeColor: { light: "#ffffff", dark: "#131314" },
    load,
  };
}

test("AC7: presentation option accepts declared values and refuses undeclared pack presentation values at install", () => {
  registerPresentationOption("chat.message", ["bubble", "flat"], "bubble");
  assert.equal(presentationValue("chat.message"), "bubble");

  const invalid = makePack({ id: "bad", presentation: { "chat.message": "cards" } });
  assert.match(refusal(invalid) ?? "", /not among \[bubble, flat\]/);
  assert.equal(installPack(invalid), false);
  assert.equal(presentationValue("chat.message"), "bubble");

  const valid = makePack({ id: "flatpack", presentation: { "chat.message": "flat" } });
  assert.equal(refusal(valid), undefined);
  assert.equal(installPack(valid), true);
  assert.equal(presentationValue("chat.message"), "flat");
});

test("AC17: stale or uninstalled cached pack id self-heals to first installed pack", () => {
  const list = [
    makeDescriptor("alpha", async () => ({ pack: makePack({ id: "alpha" }) })),
    makeDescriptor("beta", async () => ({ pack: makePack({ id: "beta" }) })),
  ];
  assert.equal(resolveInstalledPackId("beta", list), "beta");
  assert.equal(resolveInstalledPackId("removed-pack", list), "alpha");
  assert.equal(resolveInstalledPackId(undefined, list), "alpha");
  assert.equal(resolveInstalledPackId("alpha", []), undefined);
});

test("AC17: slow or failing pack load times out and safely falls back to the next installed pack", async () => {
  const list = [
    makeDescriptor("slow", () => new Promise(() => {})),
    makeDescriptor("healthy", async () => ({ pack: makePack({ id: "healthy" }) })),
  ];
  registerInstalledPacks(list);
  const installed = await loadAndInstallPack("slow", list, 25);
  assert.equal(installed, "healthy");
});
