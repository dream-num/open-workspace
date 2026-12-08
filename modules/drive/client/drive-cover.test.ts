import assert from "node:assert/strict";
import { test } from "node:test";
import { SHARED_DRIVE_THEMES, sharedDriveTheme } from "./drive-cover-theme.ts";

test("sharedDriveTheme is deterministic and covers all built-in cover themes", () => {
  assert.equal(SHARED_DRIVE_THEMES.length, 8);
  const first = sharedDriveTheme("drive-policies");
  assert.equal(sharedDriveTheme("drive-policies"), first);
  assert.ok(sharedDriveTheme("").id.length > 0);

  const seen = new Set<string>();
  for (let i = 0; i < 64; i++) seen.add(sharedDriveTheme(`team-drive-${i}`).id);
  assert.equal(seen.size, SHARED_DRIVE_THEMES.length);

  for (const theme of SHARED_DRIVE_THEMES) {
    assert.match(theme.base, /^#[0-9a-f]{6}$/i);
    assert.match(theme.sky, /^#[0-9a-f]{6}$/i);
    assert.match(theme.mid, /^#[0-9a-f]{6}$/i);
    assert.match(theme.accent, /^#[0-9a-f]{6}$/i);
    assert.match(theme.highlight, /^#[0-9a-f]{6}$/i);
  }
});
