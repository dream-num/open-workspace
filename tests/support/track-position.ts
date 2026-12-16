import { expect, type Locator } from "@playwright/test";

/** Sample every paint. The notification must keep its node, while successive pages can draw their own navigation. */
export async function trackPosition(locator: Locator, mode: "same-node" | "navigation" = "same-node") {
  const monitor = await locator.evaluateHandle((element, mode) => {
    const selector = mode === "navigation" ? `nav[aria-label="${CSS.escape(element.getAttribute("aria-label")!)}"]` : undefined;
    const initial = element.getBoundingClientRect();
    const result = { missing: 0, shifted: 0, covered: 0, samples: 0, frame: 0 };
    function sample() {
      result.samples++;
      const current = selector ? document.querySelector(selector) : element;
      if (!current?.isConnected || !current.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
        result.missing++;
      } else {
        const rect = current.getBoundingClientRect();
        if (rect.x !== initial.x || rect.y !== initial.y || rect.width !== initial.width || !rect.height ||
            (!selector && rect.height !== initial.height)) result.shifted++;
        if (!selector && !current.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) result.covered++;
      }
      result.frame = requestAnimationFrame(sample);
    }
    sample();
    return result;
  }, mode);
  return async () => {
    const frames = await monitor.evaluate(result => {
      cancelAnimationFrame(result.frame);
      return { missing: result.missing, shifted: result.shifted, covered: result.covered, samples: result.samples };
    });
    await monitor.dispose();
    expect(frames.samples).toBeGreaterThan(1);
    expect(frames, locator.toString()).toMatchObject({ missing: 0, shifted: 0, covered: 0 });
  };
}
