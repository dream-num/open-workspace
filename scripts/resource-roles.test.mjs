import assert from "node:assert/strict";
import { test } from "node:test";
import { resourceRoleProblems } from "./capabilities.mjs";

/*
 * Verifies the BP57 Step D (Part A.3.4) `pnpm check` gate:
 * any module that introduces a capability acting on a resource kind without declaring a
 * `manifest.resourceRoles` mapping onto the four core roles (viewer, commenter, editor, manager)
 * is refused by `pnpm check`.
 */

test("resourceRoleProblems accepts valid module mappings covering every capability resource kind", () => {
  const problems = resourceRoleProblems(
    [
      {
        module: "chat",
        resourceKind: "chat.conversation",
        label: "Chat space",
        roles: [
          { role: "member", coreRole: "editor" },
          { role: "manager", coreRole: "manager" },
          { role: "owner", coreRole: "manager" },
        ],
      },
      {
        module: "meet",
        resourceKind: "meet.meeting",
        label: "Meeting",
        roles: [
          { role: "participant", coreRole: "editor" },
          { role: "host", coreRole: "manager" },
        ],
      },
    ],
    [
      { id: "chat.room.create", module: "chat", acts: [{ act: "create", resource: "chat.conversation" }] },
      { id: "meet.meeting.create", module: "meet", acts: [{ act: "create", resource: "meet.meeting" }] },
    ],
  );
  assert.deepEqual(problems, []);
});

test("resourceRoleProblems refuses a capability whose resource kind lacks a resourceRoles mapping", () => {
  const problems = resourceRoleProblems(
    [],
    [
      { id: "calendar.event.create", module: "calendar", acts: [{ act: "create", resource: "calendar.event" }] },
    ],
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /calendar\.event/);
  assert.match(problems[0], /lacks a manifest resourceRoles mapping/);
});

test("resourceRoleProblems refuses unknown grant resource kinds, duplicate mappings, and invalid core roles", () => {
  const problems = resourceRoleProblems(
    [
      {
        module: "chat",
        resourceKind: "chat.conversation",
        roles: [{ role: "owner", coreRole: "super_owner" }],
      },
      {
        module: "chat",
        resourceKind: "chat.conversation",
        roles: [{ role: "member", coreRole: "editor" }],
      },
      {
        module: "custom",
        resourceKind: "undeclared.thing",
        roles: [{ role: "viewer", coreRole: "viewer" }],
      },
    ],
    [],
  );
  assert.ok(problems.some((p) => p.includes("invalid coreRole")), `expected invalid coreRole error: ${problems.join("; ")}`);
  assert.ok(problems.some((p) => p.includes("mapped twice")), `expected duplicate mapping error: ${problems.join("; ")}`);
  assert.ok(problems.some((p) => p.includes("not declared in platform/core/src/grant.ts")), `expected undeclared kind error: ${problems.join("; ")}`);
});
