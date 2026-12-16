import assert from "node:assert/strict";
import { test } from "node:test";
import { brandForTheme, brandTokens } from "./brand.ts";

test("a shared logo follows the theme in every location, even when only one image is set", () => {
  const light = { url: "/light.png" };
  const dark = { url: "/dark.png" };
  const both = { sharedLogo: light, sharedLogoDark: dark };
  for (const slot of ["logo", "mark", "signInLogo", "favicon"] as const) {
    assert.equal(brandForTheme(both, "light")[slot], light);
    assert.equal(brandForTheme(both, "dark")[slot], dark);
    assert.equal(brandForTheme({ sharedLogo: light }, "dark")[slot], light);
    assert.equal(brandForTheme({ sharedLogoDark: dark }, "light")[slot], dark);
    assert.equal(brandForTheme({}, "light")[slot], undefined);
  }
});

test("location overrides survive shared logo changes and never become another location's default", () => {
  const logo = { url: "/private.png" };
  const markDark = { url: "/small.png" };
  const favicon = { url: "/tab.png" };
  const sharedLogo = { url: "/shared.png" };
  const sharedLogoDark = { url: "/dark.png" };
  const overrides = { logo, markDark, favicon };
  assert.equal(brandForTheme(overrides, "light").signInLogo, undefined);
  const light = brandForTheme({ ...overrides, sharedLogo }, "light");
  assert.equal(light.logo, logo);
  assert.equal(light.mark, sharedLogo);
  assert.equal(light.favicon, favicon);
  const dark = brandForTheme({ ...overrides, sharedLogo, sharedLogoDark }, "dark");
  assert.equal(dark.logo, logo);
  assert.equal(dark.mark, markDark);
  assert.equal(dark.favicon, favicon);
  assert.equal(dark.signInLogo, sharedLogoDark);
});

test("a brand writes its ramp over the pack's primary palette and names the pack's contexts, and nothing else", () => {
  assert.deepEqual(brandTokens(undefined), { properties: {}, attributes: {} });
  assert.deepEqual(brandTokens({ name: "Northstar Freight", font: "default", shape: null }), { properties: {}, attributes: {} });
  assert.deepEqual(brandTokens({ ramp: { 100: "#D8E5E0", 600: "#0b5c4a" }, font: "serif", shape: "square" }), {
    properties: { "--ow-palette-primary-100": "#d8e5e0", "--ow-palette-primary-600": "#0b5c4a" },
    attributes: { brandColor: "", shape: "square", font: "serif" },
  });
  // What does not have the form of a color, a step or a context's name is never written into the page's styles.
  assert.deepEqual(brandTokens({
    ramp: { 600: "red; background: url(https://elsewhere.example/x)", "600; x": "#0b5c4a", 700: "#12345" },
    font: "serif; } body { display: none", shape: "Square",
  }), { properties: {}, attributes: {} });
});
