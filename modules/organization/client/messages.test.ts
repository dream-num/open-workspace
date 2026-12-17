import assert from "node:assert/strict";
import { test } from "node:test";
import { actions } from "@open-workspace/core/access";
import { accessReviewViaKinds, publicationActions } from "@open-workspace/core/access-review";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import { reviewResources } from "./reviewResources.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("The organization pages' Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The console pages and the Groups launcher entry keep their English beside the entry.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^organization\.(admin\.|app\.groups\.(name|description)$)/);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("Access review labels cover resource types, actions, sources and publications in both languages", () => {
  const categories = {
    type: reviewResources.map(resource => resource.type),
    action: actions,
    via: accessReviewViaKinds,
    link: publicationActions,
  };
  for (const [category, values] of Object.entries(categories)) {
    for (const value of values) {
      const id = "organization.accessReview." + category + "." + value;
      assert.ok(id in english && id in chinese, id);
    }
  }
});
