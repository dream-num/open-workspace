import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

function walkTsx(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsx(full));
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

function countControls(dir) {
  const counts = { button: 0, select: 0, textarea: 0, input: 0 };
  for (const file of walkTsx(join(root, dir))) {
    const src = readFileSync(file, "utf8");
    counts.button += (src.match(/<button\b/g) ?? []).length;
    counts.select += (src.match(/<select\b/g) ?? []).length;
    counts.textarea += (src.match(/<textarea\b/g) ?? []).length;
    counts.input += (src.match(/<input\b/g) ?? []).length;
  }
  return counts;
}

test("U7: @material/web and unused lucide-react are completely removed", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.dependencies?.["@material/web"], undefined, "@material/web must be removed from root package.json");
  assert.equal(pkg.dependencies?.["lucide-react"], undefined, "lucide-react must be removed from root package.json");
  const corePkg = JSON.parse(readFileSync(join(root, "platform/client-core/package.json"), "utf8"));
  assert.equal(corePkg.exports?.["./ui/MaterialButton"], undefined, "MaterialButton export must be removed");
  for (const dir of ["modules", "platform/client-core/src"]) {
    for (const file of walkTsx(join(root, dir))) {
      const src = readFileSync(file, "utf8");
      assert.doesNotMatch(src, /@material\/web|ui\/MaterialButton|<MaterialButton\b|<MaterialIconButton\b/, `${file} still references MaterialButton or @material/web`);
    }
  }
});

test("U7: shared UI primitives use per-component subpath exports with no single ui barrel", () => {
  const corePkg = JSON.parse(readFileSync(join(root, "platform/client-core/package.json"), "utf8"));
  assert.equal(corePkg.exports?.["./ui"], undefined, "must not expose a single ./ui barrel that bloats the entry script");
  const required = [
    "Badge", "Banner", "Button", "Card", "Checkbox", "Chip", "Dialog", "IconButton",
    "ListItem", "Menu", "NavItem", "Popover", "Radio", "Select", "Snackbar", "Switch",
    "Tabs", "TextArea", "TextField", "Tooltip",
  ];
  for (const name of required) {
    assert.equal(corePkg.exports?.[`./ui/${name}`], `./src/ui/${name}.tsx`, `missing subpath export ./ui/${name}`);
  }
});

test("U7: shared Select keeps native <select> for progressive base-select styling and E2E compatibility", () => {
  const src = readFileSync(join(root, "platform/client-core/src/ui/Select.tsx"), "utf8");
  assert.match(src, /<select\b/, "Select must render a native <select> element");
  assert.doesNotMatch(src, /@base-ui\/react\/select/, "standard form Select must not wrap Base UI Select");
});

test("single-choice fields use the shared native select value and picker", () => {
  const control = join(root, "platform/client-core/src/ui/Select.tsx");
  const raw = ["platform/client-core/src", "modules", "apps/web/src", "interfaces"]
    .flatMap(dir => walkTsx(join(root, dir)))
    .filter(file => file !== control && /<select[\s>]/.test(readFileSync(file, "utf8")));
  assert.deepEqual(raw, [], "use Select or SelectControl for a consistent value box and picker");
});

test("U7: raw HTML control counts stay at or below the post-U7b ceiling in migrated core areas", () => {
  // Lowered from pre-U7b baseline (home: 30/1/0/6, chat: 340/26/10/113, drive: 129/34/2/52, mail: 189/26/9/87, calendar: 210/32/6/88).
  const ceilings = {
    "platform/client-core/src/home": { button: 28, select: 0, textarea: 0, input: 6 },
    "modules/chat/client": { button: 340, select: 0, textarea: 10, input: 113 },
    "modules/drive/client": { button: 129, select: 0, textarea: 2, input: 50 },
    "modules/mail/client": { button: 189, select: 0, textarea: 9, input: 87 },
    "modules/calendar/client": { button: 210, select: 0, textarea: 6, input: 88 },
  };
  for (const [dir, max] of Object.entries(ceilings)) {
    const actual = countControls(dir);
    for (const kind of ["button", "select", "textarea", "input"]) {
      assert.ok(
        actual[kind] <= max[kind],
        `${dir} raw <${kind}> count regressed: ${actual[kind]} > ceiling ${max[kind]}`,
      );
    }
  }
});

test("Material Symbols use the documented UI sizes and the font's stroke", () => {
  const sizes = [14, 16, 18, 20, 24, 48];
  const violations = [];
  for (const dir of ["platform/client-core/src", "modules", "apps/web/src", "interfaces"]) {
    for (const file of walkTsx(join(root, dir))) {
      const src = readFileSync(file, "utf8");
      const symbols = [];
      for (const [, names] of src.matchAll(/import\s*\{([^{}]+)\}\s*from\s*["'](?:[^"']+\/ui|\.)\/icons["']/g)) {
        for (const name of names.split(",")) symbols.push(name.trim().split(/\s+as\s+/).at(-1));
      }
      if (!symbols.length) continue;
      for (const [tag, name, attrs] of src.matchAll(/<([A-Z]\w*)\b([^<>]*)\/>/g)) {
        if (!symbols.includes(name)) continue;
        const size = attrs.match(/\bsize\s*=\s*(?:\{\s*|["'])(\d+)(?:\s*\}|["'])/)?.[1];
        // Drive uses a full-size folder illustration on the empty projects page.
        const illustration = name === "FolderKanban" && size === "200" && file.endsWith(join("drive", "client", "Drive.tsx"));
        if ((size && !illustration && !sizes.includes(Number(size))) || /\bstrokeWidth\s*=/.test(attrs)) {
          violations.push(`${file} ${tag}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], "Follow the UI icon sizes in docs/ui/README.md");
});
