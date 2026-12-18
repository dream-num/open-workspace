import assert from "node:assert/strict";
import { test } from "node:test";
import { delegatableAdminPrivileges } from "@open-workspace/core/departments";
import { actions } from "@open-workspace/core/access";
import { accessReviewViaKinds, publicationActions } from "@open-workspace/core/access-review";
import {
  groupArchiveVisibilities, groupJoinPolicies, groupModerationPolicies, groupModerationStates, groupPostPolicies,
  groupRoles, groupSubscriptions, groupTopicStatuses,
} from "@open-workspace/core/groups";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import { reviewResources } from "./reviewResources.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Every optional department responsibility has a localized name", () => {
  for (const privilege of delegatableAdminPrivileges) {
    const key = `organization.adminscopes.priv.${privilege}`;
    for (const catalog of [english, chinese]) assert.ok(Object.hasOwn(catalog, key), key);
  }
});

test("The organization pages' Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The console pages and the Groups launcher entry keep their English beside the entry.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^organization\.(admin\.|app\.groups\.(name|description)$)/);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("Groups views, permissions, inbox filters and membership labels exist in both languages", () => {
  const views = ["my_groups", "recent", "all", "favorite", "stars"];
  const categories = {
    "app.filter": [...views, "managed"],
    emptyView: views,
    guide: ["collaboration", "departments", "policy"],
    kind: ["user", "group"],
    role: groupRoles,
    subscription: groupSubscriptions,
    status: [...groupTopicStatuses, "mine", "unassigned"],
    moderation: groupModerationStates,
    joinPolicy: groupJoinPolicies,
    postPolicy: groupPostPolicies,
    archiveVisibility: groupArchiveVisibilities,
    moderationPolicy: groupModerationPolicies,
  };
  for (const [category, values] of Object.entries(categories)) {
    for (const value of values) {
      const id = "organization.groups." + category + "." + value;
      assert.ok(id in english && id in chinese, id);
    }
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
