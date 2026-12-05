import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ancestorIdsOf, DEFAULT_DEPARTMENT_DEPTH_LIMIT, departmentCapabilities, departmentDepth, departmentEvents,
  departmentIdPath, formatDepartmentPath, isDepartmentPath, isDescendantPath, isValidDepartment,
  isValidDepartmentAudience, isValidDepartmentHead, isValidDepartmentMember, isValidMemberProfileFields,
  normalizeDepartmentAudience, normalizeDepartmentCode, normalizeDepartmentName, parseDepartmentPath,
  rewriteSubtreePath,
} from "./departments.ts";

test("department path parsing, formatting and validation follow Google-style /Sales/East", () => {
  assert.deepEqual(parseDepartmentPath("/"), []);
  assert.deepEqual(parseDepartmentPath("/Sales"), ["Sales"]);
  assert.deepEqual(parseDepartmentPath("/Sales/East/Enterprise"), ["Sales", "East", "Enterprise"]);
  assert.equal(parseDepartmentPath("Sales/East"), undefined);
  assert.equal(parseDepartmentPath("/Sales/"), undefined);
  assert.equal(parseDepartmentPath("/Sales//East"), undefined);
  assert.equal(parseDepartmentPath("/Sales/ East"), undefined);
  assert.equal(parseDepartmentPath("/Sales/East\n"), undefined);

  assert.equal(formatDepartmentPath([]), "/");
  assert.equal(formatDepartmentPath(["Sales", "East"]), "/Sales/East");
  assert.equal(formatDepartmentPath(["  Sales  ", "East"]), "/Sales/East");
  assert.throws(() => formatDepartmentPath(["Sales/West"]));
  assert.throws(() => formatDepartmentPath([""]));

  assert.equal(isDepartmentPath("/Sales/East"), true);
  assert.equal(isDepartmentPath("Sales/East"), false);
  assert.equal(normalizeDepartmentName("  Engineering  "), "Engineering");
  assert.equal(normalizeDepartmentName("Eng/Core"), undefined);
  assert.equal(normalizeDepartmentCode("  ENG-01 "), "ENG-01");
  assert.equal(normalizeDepartmentCode("ENG 01"), undefined);
  assert.equal(normalizeDepartmentCode("ENG/01"), undefined);
});

test("ancestor-id path helpers compute depth, descendants and subtree rewrites", () => {
  const root = departmentIdPath(null, "d-root");
  const child = departmentIdPath(root, "d-child");
  const leaf = departmentIdPath(child, "d-leaf");
  assert.equal(root, "/d-root");
  assert.equal(child, "/d-root/d-child");
  assert.equal(leaf, "/d-root/d-child/d-leaf");
  assert.equal(departmentDepth(root), 1);
  assert.equal(departmentDepth(leaf), 3);
  assert.deepEqual(ancestorIdsOf(leaf), ["d-root", "d-child", "d-leaf"]);

  assert.equal(isDescendantPath(leaf, root), true);
  assert.equal(isDescendantPath(root, root), true);
  assert.equal(isDescendantPath(root, root, true), false);
  assert.equal(isDescendantPath("/d-root-2", root), false);

  assert.equal(rewriteSubtreePath(child, child, "/d-other/d-child"), "/d-other/d-child");
  assert.equal(rewriteSubtreePath(leaf, child, "/d-other/d-child"), "/d-other/d-child/d-leaf");
  assert.throws(() => rewriteSubtreePath("/d-other", child, "/d-new"));
});

test("runtime schemas and audience defaults validate core department models", () => {
  assert.equal(DEFAULT_DEPARTMENT_DEPTH_LIMIT, 15);
  assert.deepEqual(normalizeDepartmentAudience({ departmentId: " d-1 " }), { departmentId: "d-1", includeDescendants: true });
  assert.deepEqual(normalizeDepartmentAudience({ departmentId: "d-1", includeDescendants: false }), { departmentId: "d-1", includeDescendants: false });

  assert.equal(isValidDepartment({
    id: "d-1", workspaceId: "default", parentId: null, name: "Sales", sortOrder: 0, path: "/d-1",
    displayPath: "/Sales", state: "active", createdAt: 1, updatedAt: 1, version: 1,
  }), true);
  assert.equal(isValidDepartment({ id: "", workspaceId: "default" }), false);

  assert.equal(isValidDepartmentHead({ departmentId: "d-1", memberId: "u-1", sortOrder: 0, name: "Ada" }), true);
  assert.equal(isValidDepartmentMember({ departmentId: "d-1", memberId: "u-1", isPrimary: true, addedAt: 1, name: "Ada", title: "VP" }), true);
  assert.equal(isValidMemberProfileFields({ title: "Staff Engineer", managerId: "u-2", employeeId: "E-42", costCenter: "CC-100" }), true);
  assert.equal(isValidMemberProfileFields({ title: null, managerId: null }), true);
  assert.equal(isValidDepartmentAudience({ departmentId: "d-1" }), true);
  assert.equal(isValidDepartmentAudience({ departmentId: "d-1", includeDescendants: false }), true);
  assert.equal(isValidDepartmentAudience({ departmentId: "" }), false);

  assert.equal(Object.keys(departmentCapabilities).length, 10);
  assert.equal(Object.keys(departmentEvents).length, 6);
});
