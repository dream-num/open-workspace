import { expect, type Locator } from "@playwright/test";

// A square SVG can still contain a wide fit-to-screen symbol. Measure the painted corners too.
export async function fullscreenIcon(button: Locator) {
  const svg = button.locator("svg");
  await expect(svg).toBeVisible();
  const icon = await svg.evaluate(node => {
    const box = node.getBoundingClientRect();
    const path = node.querySelector("path")!;
    const shape = path.getBoundingClientRect();
    return { width: box.width, height: box.height, drawnWidth: shape.width, drawnHeight: shape.height, path: path.getAttribute("d") };
  });
  expect(icon.width).toBe(icon.height);
  expect(icon.drawnWidth).toBeGreaterThan(0);
  expect(icon.drawnWidth).toBeCloseTo(icon.drawnHeight, 1);
  return icon.path;
}
