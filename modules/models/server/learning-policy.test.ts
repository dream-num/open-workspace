import assert from "node:assert/strict";
import { test } from "node:test";
import { bindingDepartmentChain } from "./learning-policy.ts";

test("model bindings use a live path and skip the directory tree even for an empty path", async () => {
  let reads = 0;
  const directory = {
    async listDepartments() { reads++; return []; },
    async departmentChain(workspace: string, target: { user?: string; department?: string }) {
      assert.equal(workspace, "work");
      if (target.department === "inactive") return [];
      assert.deepEqual(target, { user: "reader" });
      return ["root", "team"];
    },
  };
  assert.deepEqual(await bindingDepartmentChain(directory, "work", undefined, undefined), []);
  assert.deepEqual(await bindingDepartmentChain(directory, "work", undefined, "reader"), ["root", "team"]);
  assert.deepEqual(await bindingDepartmentChain(directory, "work", "inactive", "reader"), []);
  assert.equal(reads, 0);
});

test("model bindings retain ancestor overrides when only the directory tree is available", async () => {
  let reads = 0;
  const directory = {
    async listDepartments() {
      reads++;
      return [{ id: "team", parentId: "root", name: "Team", displayPath: "Root / Team" }];
    },
  };
  const broken = { ...directory, async departmentChain(): Promise<string[]> { throw Error("Unavailable"); } };
  assert.deepEqual(await bindingDepartmentChain(directory, "work", "team", undefined), ["root", "team"]);
  assert.deepEqual(await bindingDepartmentChain(broken, "work", "team", undefined), ["root", "team"]);
  assert.deepEqual(await bindingDepartmentChain(broken, "work", undefined, "reader"), []);
  assert.equal(reads, 2);
});
