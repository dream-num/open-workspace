/*
 * The check that keeps stylesheets turning with the reading direction (G5; GLB-044). A stylesheet names the sides
 * of a box logically: `margin-inline-start`, `padding-inline`, `inset-inline-end`, `text-align: start`,
 * `border-start-end-radius`. In a left-to-right language these are the left and right they replaced, value for
 * value; in Arabic or Persian the layout turns by itself, with no second stylesheet. A physical side is right only
 * where the direction of text has no say, such as a box centred with `left: 50%`; such a declaration says so in a
 * comment right behind it that begins with `physical:` and gives the reason.
 *
 * Each package's tests run this over its own stylesheets. What it cannot see, and what a right-to-left language
 * still needs by hand, is a movement (`translate`, `transform`) and a picture's position (`background-position`).
 */

function values(value: string): string[] {
  const parts: string[] = [];
  let depth = 0, current = "";
  for (const character of value.trim()) {
    if (character === "(") depth++;
    if (character === ")") depth--;
    if (character === " " && depth === 0) { if (current) parts.push(current); current = ""; } else current += character;
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * The declarations of a stylesheet that name a physical left or right, each as `selector { declaration }`. An empty
 * list means the stylesheet turns with the direction.
 */
export function physicalSides(css: string): string[] {
  const found: string[] = [];
  // A declaration marked as physical on purpose is taken out with its mark; other comments are only removed.
  const read = css.replace(/[a-z-]+\s*:[^;{}]*;\s*\/\*\s*physical:[^*]*\*\//g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const rule of read.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selector = rule[1].trim().replace(/\s+/g, " ");
    for (const declaration of rule[2].split(";")) {
      const at = declaration.indexOf(":");
      if (at < 0) continue;
      const property = declaration.slice(0, at).trim();
      const value = declaration.slice(at + 1).trim().replace(/\s*!important$/, "");
      const four = values(value);
      const physical = /^(margin|padding)-(left|right)$/.test(property)
        || /^border-(left|right)(-color|-width|-style)?$/.test(property)
        || /^border-(top|bottom)-(left|right)-radius$/.test(property)
        || property === "left" || property === "right"
        || ((property === "text-align" || property === "float" || property === "clear") && (value === "left" || value === "right"))
        // Four values name top, right, bottom and left. They are physical once the right differs from the left.
        || ((property === "margin" || property === "padding" || property === "inset") && four.length === 4 && four[1] !== four[3])
        || (property === "border-radius" && !value.includes("/") && four.length === 4 && (four[0] !== four[1] || four[2] !== four[3]));
      if (physical) found.push(`${selector} { ${property}: ${value} }`);
    }
  }
  return found;
}
