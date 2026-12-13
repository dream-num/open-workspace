import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccessRepository, GrantRow } from "./repository.ts";

/* What every store of grants and settings does, run against each (memory here, both databases in platform/database). */

const grant = (resource: string, change: Partial<GrantRow> = {}): GrantRow => ({
  type: "drive.file", resource, subject: { kind: "user", id: "grace" }, role: "viewer", grantedBy: "ada", grantedAt: 100, ...change,
});

export function accessRepositoryContract(name: string, make: () => AccessRepository | Promise<AccessRepository>) {
  test(`${name}: grants are kept per resource and subject, changed in place, and found by subject`, async () => {
    const store = await make();
    await store.putGrant("default", grant("f1"));
    await store.putGrant("default", grant("f1", { subject: { kind: "group", id: "g1" }, role: "editor", grantedAt: 101 }));
    await store.putGrant("default", grant("f2", { subject: { kind: "members" }, role: "commenter", grantedAt: 102 }));
    await store.putGrant("other", grant("f1", { subject: { kind: "user", id: "eve" } }));
    assert.deepEqual(await store.grants("default", "drive.file", ["f1"]), [grant("f1"), grant("f1", { subject: { kind: "group", id: "g1" }, role: "editor", grantedAt: 101 })]);
    await store.putGrant("default", grant("f1", { role: "editor", grantedAt: 200, grantedBy: "bob" }));
    assert.deepEqual((await store.grants("default", "drive.file", ["f1"])).map((entry) => [entry.subject, entry.role, entry.grantedBy]),
      [[{ kind: "group", id: "g1" }, "editor", "ada"], [{ kind: "user", id: "grace" }, "editor", "bob"]]);
    assert.deepEqual(await store.granted("default", "drive.file", [{ kind: "user", id: "grace" }, { kind: "members" }]), ["f1", "f2"]);
    assert.deepEqual(await store.granted("default", "drive.file", [{ kind: "user", id: "eve" }]), []);
    assert.deepEqual((await store.grantedKinds("default", "drive.file", ["group", "members", "chat.room"])).sort(), ["group", "members"]);
    assert.deepEqual(await store.grantedKinds("other", "drive.file", ["group", "user"]), ["user"]);
    assert.deepEqual(await store.grantedKinds("default", "sites.site", ["user"]), []);
    // Everything one subject was given, across types and in that organization alone (K6).
    await store.putGrant("default", grant("s1", { type: "sites.site", role: "manager", grantedAt: 201 }));
    assert.deepEqual((await store.grantsOf("default", { kind: "user", id: "grace" })).map((entry) => [entry.type, entry.resource, entry.role]),
      [["drive.file", "f1", "editor"], ["sites.site", "s1", "manager"]]);
    assert.deepEqual(await store.grantsOf("default", { kind: "user", id: "eve" }), []);
    await store.removeGrant("default", "drive.file", "f1", { kind: "user", id: "grace" });
    assert.deepEqual((await store.grants("default", "drive.file", ["f1", "f2"])).map((entry) => entry.resource), ["f1", "f2"]);
    await store.forget("default", "drive.file", ["f1"]);
    assert.deepEqual((await store.grants("default", "drive.file", ["f1", "f2"])).map((entry) => entry.resource), ["f2"]);
    assert.equal((await store.grants("other", "drive.file", ["f1"])).length, 1);
  });

  test(`${name}: a setting is written against the version it was read at`, async () => {
    const store = await make();
    const setting = { type: "drive.file", resource: "f1", key: "take_out" as const, value: "editor" as const, changedBy: "ada", changedAt: 100 };
    assert.equal(await store.putSetting("default", setting, 1), false);
    assert.equal(await store.putSetting("default", setting, 0), true);
    assert.equal(await store.putSetting("default", { ...setting, value: "manager" }, 0), false);
    assert.equal(await store.putSetting("default", { ...setting, value: "manager", changedAt: 200 }, 1), true);
    assert.deepEqual(await store.settings("default", "drive.file", ["f1", "f9"]), [{ ...setting, value: "manager", changedAt: 200, version: 2 }]);
    assert.deepEqual(await store.settings("other", "drive.file", ["f1"]), []);
    // An administrator's value and lock are kept with the row, and go when a later change names neither (W13).
    const lock = { reason: "Holds customer data", by: "hedy", at: 300 };
    assert.equal(await store.putSetting("default", { ...setting, changedBy: "hedy", changedAt: 300, byAdministrator: true, lock }, 2), true);
    assert.deepEqual(await store.settings("default", "drive.file", ["f1"]), [{ ...setting, changedBy: "hedy", changedAt: 300, version: 3, byAdministrator: true, lock }]);
    assert.equal(await store.putSetting("default", { ...setting, changedAt: 400 }, 3), true);
    assert.deepEqual(await store.settings("default", "drive.file", ["f1"]), [{ ...setting, changedAt: 400, version: 4 }]);
  });

  test(`${name}: a place's protection is kept with its setting, changed in place and taken off (EN2)`, async () => {
    const store = await make();
    const finance = { type: "drive.file", id: "d1", approvers: "managers" as const, reverifyHours: 16, exportVerify: true, approvalDays: 90, by: "hedy", at: 100 };
    await store.putProtection("default", finance);
    await store.putProtection("default", { ...finance, id: "f9", approvers: "administrators", exportVerify: false, at: 101 });
    await store.putProtection("other", { ...finance, id: "d1", at: 102 });
    assert.deepEqual(await store.protections("default"), [finance, { ...finance, id: "f9", approvers: "administrators", exportVerify: false, at: 101 }]);
    assert.deepEqual(await store.protections("default", "drive.file", ["d1", "f2"]), [finance]);
    assert.deepEqual(await store.protections("default", "drive.file", []), []);
    await store.putProtection("default", { ...finance, reverifyHours: 1, at: 200 });
    assert.deepEqual((await store.protections("default", "drive.file", ["d1"])).map((place) => [place.reverifyHours, place.at]), [[1, 200]]);
    assert.equal(await store.removeProtection("default", "drive.file", "d1"), true);
    assert.equal(await store.removeProtection("default", "drive.file", "d1"), false);
    assert.deepEqual((await store.protections("default")).map((place) => place.id), ["f9"]);
    assert.equal((await store.protections("other")).length, 1, "each organization's own");
  });

  test(`${name}: parts are kept with their parent and line, written against their version, and forgotten (PP1)`, async () => {
    const store = await make();
    const part = {
      type: "office.part", id: "p1", parent: "f1", kind: "sheet.range", name: "Totals", line: { edit: "named" as const, actions: { sort: "all" as const } },
      detail: { scope: 1 }, createdBy: "ada", createdAt: 100, changedBy: "ada", changedAt: 100, version: 1,
    };
    assert.equal(await store.putPart("default", part, 0), true);
    assert.equal(await store.putPart("default", part, 0), false, "made once");
    assert.equal(await store.putPart("default", { ...part, id: "p2", detail: undefined, createdAt: 101 }, 0), true);
    assert.equal(await store.putPart("default", { ...part, id: "p3", parent: "f2", createdAt: 102 }, 0), true);
    assert.equal(await store.putPart("other", { ...part, name: "Elsewhere" }, 0), true);
    const { detail: _detail, ...plain } = part;
    assert.deepEqual(await store.parts("default", "office.part", ["p2", "p1", "p9"]), [part, { ...plain, id: "p2", createdAt: 101 }]);
    assert.deepEqual((await store.partsUnder("default", "office.part", ["f1"])).map((found) => found.id), ["p1", "p2"]);
    assert.deepEqual(await store.parts("default", "office.part", []), []);
    assert.equal(await store.putPart("default", { ...part, name: "Inputs", changedAt: 200 }, 2), false, "against the version it was read at");
    assert.equal(await store.putPart("default", { ...part, name: "Inputs", changedBy: "bob", changedAt: 200, removedAt: 300 }, 1), true);
    assert.deepEqual(await store.parts("default", "office.part", ["p1"]), [{ ...part, name: "Inputs", changedBy: "bob", changedAt: 200, removedAt: 300, version: 2 }]);
    assert.equal(await store.putPart("default", { ...part, name: "Inputs", version: 3 }, 2), true);
    assert.equal((await store.parts("default", "office.part", ["p1"]))[0].removedAt, undefined, "back in its content");
    await store.forgetParts("default", "office.part", ["p1", "p3"]);
    assert.deepEqual((await store.partsUnder("default", "office.part", ["f1", "f2"])).map((found) => found.id), ["p2"]);
    assert.deepEqual((await store.parts("other", "office.part", ["p1"])).map((found) => found.name), ["Elsewhere"], "each organization's own");
  });
}
