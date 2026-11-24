import assert from "node:assert/strict";
import { test } from "node:test";
import { BRAND_LINKS, BRAND_STEPS, TEXT_CONTRAST, brandKeys, brandLinks, brandRamp, brandSettings, checkBrandColor, contrast, luminance } from "./brand.ts";
import { loadDeployment } from "./loader.ts";
import { memoryConfig } from "./memory.ts";
import { organizationSettings } from "./platform.ts";
import { sealedSecrets } from "./secrets.ts";
import { createConfiguration } from "./service.ts";

function configuration(variables: Record<string, string> = {}) {
  const repository = memoryConfig();
  return createConfiguration({ definitions: organizationSettings, deployment: loadDeployment(organizationSettings, variables), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)) });
}
const northstar = { organization: "northstar" };
const change = (value: unknown, expectedVersion = 0) => ({ value, expectedVersion, actor: "ada" });

test("the default pack's color gives the default pack's ramp back, and every color a ramp of the same weights", () => {
  // The steps of interfaces/google/tokens: a channel may differ by the rounding of the way there and back.
  const google = { 50: "#e8f0fe", 100: "#d3e3fd", 200: "#a8c7fa", 300: "#7cacf8", 400: "#4285f4", 500: "#1a73e8", 600: "#0b57d0", 700: "#0842a0", 800: "#062e6f", 900: "#041e49" };
  const ramp = brandRamp("#0B57D0");
  assert.equal(ramp[600], "#0b57d0");
  for (const step of BRAND_STEPS) assert.ok(Math.abs(luminance(ramp[step]) - luminance(google[step])) < 0.005, `step ${step}: ${ramp[step]} for ${google[step]}`);
  // Another hue has the same luminance at every step but its own, so every pair of steps keeps its contrast.
  for (const color of ["#0b5c4a", "#7a1fa2", "#b3261e", "#000000", "#8a4b00"]) {
    const other = brandRamp(color);
    assert.equal(other[600], color);
    for (const step of BRAND_STEPS) if (step !== 600) assert.ok(Math.abs(luminance(other[step]) - luminance(google[step])) < 0.005, `${color} step ${step}: ${other[step]}`);
  }
});

test("a color that cannot carry text is measured, refused with its ratio, and offered as the nearest shade that can", () => {
  const green = checkBrandColor("#0b5c4a");
  assert.equal(green.readable, true);
  assert.equal(green.nearest, undefined);
  assert.ok(green.onTint >= TEXT_CONTRAST && green.underWhite >= TEXT_CONTRAST);

  const yellow = checkBrandColor("#FFCC00");
  assert.equal(yellow.readable, false);
  assert.ok(yellow.onTint < 1.5 && yellow.underWhite < 2);
  // The shade offered is itself readable, and no darker than it has to be.
  const offered = checkBrandColor(yellow.nearest);
  assert.equal(offered.readable, true);
  assert.ok(offered.onTint < TEXT_CONTRAST + 0.2, `offered ${yellow.nearest} at ${offered.onTint}`);
  assert.equal(contrast("#ffffff", "#000000"), 21);
  for (const wrong of ["blue", "#12345", "#gggggg", 12, "rgb(0 0 0)"]) assert.throws(() => checkBrandColor(wrong), { code: "invalid_input" });
});

test("the brand is ordinary configuration: defaults, the deployment's values, the organization's over them, versions and history", async () => {
  const deployed = configuration({ WORKSPACE_BRAND_NAME: "Harbor Works", WORKSPACE_BRAND_COLOR: "#0B5C4A", WORKSPACE_BRAND_NAVIGATION: "Intranet|https://intranet.example/home" });
  assert.deepEqual(await deployed.resolve(brandKeys.name, northstar), { key: brandKeys.name, value: "Harbor Works", source: "environment" });
  assert.equal(await deployed.value(brandKeys.color, northstar), "#0b5c4a");
  assert.deepEqual(brandLinks(await deployed.value(brandKeys.navigation, northstar)), [{ label: "Intranet", href: "https://intranet.example/home" }]);
  assert.equal(await deployed.value(brandKeys.font, northstar), "default");
  assert.equal(await deployed.value(brandKeys.shape, northstar), "default");
  assert.equal(await deployed.value(brandKeys.logo, northstar), undefined);
  assert.equal(await deployed.value(brandKeys.imageKilobytes, northstar), 10);

  assert.equal((await deployed.change(brandKeys.name, "organization", northstar, change("  Northstar   Freight "))).value, "Northstar Freight");
  assert.deepEqual(await deployed.resolve(brandKeys.name, northstar), { key: brandKeys.name, value: "Northstar Freight", source: "organization" });
  assert.equal(await deployed.value(brandKeys.name, { organization: "elsewhere" }), "Harbor Works");
  // A change names the version it was read at.
  await assert.rejects(deployed.change(brandKeys.name, "organization", northstar, change("Late", 0)), { code: "conflict" });
  await deployed.change(brandKeys.name, "organization", northstar, change(undefined, 1));
  assert.equal(await deployed.value(brandKeys.name, northstar), "Harbor Works");
  assert.deepEqual((await deployed.history(brandKeys.name, "organization", northstar)).map((entry) => [entry.version, entry.value, entry.changedBy]),
    [[2, undefined, "ada"], [1, "Northstar Freight", "ada"]]);
  // A person has no brand of their own.
  await assert.rejects(deployed.change(brandKeys.color, "user", { ...northstar, user: "ada" }, change("#0b5c4a")), { code: "forbidden" });
});

test("what a brand may not hold is refused when it is saved, each with its reason", async () => {
  const service = configuration();
  const refuse = (key: string, value: unknown, reason: RegExp) => assert.rejects(service.change(key, "organization", northstar, change(value)), (error: { code: string; message: string }) => {
    assert.equal(error.code, "invalid_input");
    assert.match(error.message, reason);
    return true;
  });
  await refuse(brandKeys.color, "#ffcc00", /cannot be read as text on its own light tint #[0-9a-f]{6}: it measures 1\.\d\d to 1, and text needs 4\.5 to 1 .* nearest shade of it that can be read is #[0-9a-f]{6}/);
  await refuse(brandKeys.color, "#1a73e8", /measures 3\.\d\d to 1/);
  await refuse(brandKeys.color, "teal", /#rrggbb/);
  await refuse(brandKeys.name, "x".repeat(201), /1 to 200 characters/);
  await refuse(brandKeys.font, "comic", /one of default, system, serif/);
  await refuse(brandKeys.shape, "blob", /one of default, soft, square/);
  // A mark is never an address, and never a file of a kind that can run.
  await refuse(brandKeys.logo, "https://elsewhere.example/logo.png", /admin\.brand\.image\.set/);
  await refuse(brandKeys.logo, `${"a".repeat(64)}.svg`, /admin\.brand\.image\.set/);
  await refuse(brandKeys.navigation, ["Wiki"], /label, a bar and its address/);
  await refuse(brandKeys.navigation, ["Wiki|javascript:alert(1)"], /https address/);
  await refuse(brandKeys.navigation, ["Wiki|http://wiki.example"], /https address/);
  await refuse(brandKeys.navigation, ["Wiki|https://ada:secret@wiki.example"], /without credentials/);
  await refuse(brandKeys.navigation, [`${"w".repeat(41)}|https://wiki.example`], /at most 40 characters/);
  await refuse(brandKeys.navigation, Array.from({ length: BRAND_LINKS + 1 }, (_, index) => `Link ${index}|https://example.com/${index}`), /at most 12 navigation links/);
  // A limit is the deployment's to give and the organization's to tighten.
  await assert.rejects(service.change(brandKeys.imageKilobytes, "organization", northstar, change(64)), { code: "forbidden" });
  assert.equal((await service.change(brandKeys.imageKilobytes, "organization", northstar, change(5))).value, 5);

  const kept = await service.change(brandKeys.navigation, "organization", northstar, change(["Wiki | https://wiki.example", "Files|#/files"]));
  assert.deepEqual(brandLinks(kept.value), [{ label: "Wiki", href: "https://wiki.example/" }, { label: "Files", href: "#/files" }]);
  assert.equal((await service.change(brandKeys.logo, "organization", northstar, change(`${"0f".repeat(32)}.png`))).value, `${"0f".repeat(32)}.png`);
  assert.equal(brandSettings.every((definition) => definition.key.startsWith("workspace.brand.") && definition.scopes.join() === "organization" && definition.effect === "live"), true);
});
