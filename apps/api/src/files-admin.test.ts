import assert from "node:assert/strict";
import { test } from "node:test";
import type { SettingInEffect } from "@open-workspace/core/access";
import { accountsServer } from "./testing.ts";

/*
 * Files in Admin (W13; ADM-03, AUTH-01): an administrator finds any file of the organization, sees who has access and
 * its settings, changes and locks a setting, removes access and hands the file over, and never opens it. Each act,
 * and each look, is in the audit log.
 */

test("an administrator changes and locks a setting of a file they cannot open, removes access and hands it over (W13)", async (context) => {
  const { call, capability, person } = await accountsServer(context);
  const ada = await person("ada", "member");
  await person("grace", "member");
  await person("bob", "member");
  const hedy = await person("hedy", "admin");
  const made = await call("POST", "/workspace-api/files", { kind: "sheet", name: "Salaries 2027", parentId: null }, ada);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const file = made.body.id as string;
  assert.equal((await capability("drive.access.grant", { id: file, subject: { kind: "user", id: "grace" }, role: "editor" }, ada)).status, 200);

  // Hedy finds it by a part of its name; a member cannot search the organization's files.
  const found = await capability("drive.admin.file.search", { query: "salar" }, hedy);
  assert.deepEqual(found.body.map((entry: { id: string; owner: { id: string } }) => [entry.id, entry.owner.id]), [[file, "ada"]]);
  assert.equal((await capability("drive.admin.file.search", { query: "salar" }, ada)).status, 403);
  // She has no role on it: its content is not hers to read, and her Drive does not list it.
  assert.equal((await call("GET", `/workspace-api/files/${file}/content`, undefined, hedy)).status, 404);
  assert.equal((await capability("drive.file.read", { id: file }, hedy)).status, 404);

  // Admin shows who has access and each setting with where it comes from.
  const shown = (await capability("drive.admin.file.get", { id: file }, hedy)).body;
  assert.deepEqual([shown.file.name, shown.access.owner, shown.access.grants.map((grant: { subject: { id: string }; role: string }) => `${grant.subject.id} ${grant.role}`)],
    ["Salaries 2027", "ada", ["grace editor"]]);
  const takeOut = shown.access.settings.find((setting: SettingInEffect) => setting.key === "take_out") as SettingInEffect;
  assert.deepEqual([takeOut.value, takeOut.from], ["viewer", "default"]);

  // She allows only managers to take copies out, and locks it; Ada sees why and cannot change it back.
  const locked = await capability("drive.admin.setting.change", { id: file, key: "take_out", value: "manager", expectedVersion: 0, lock: "Pay data stays in the workspace" }, hedy);
  assert.equal(locked.status, 200, JSON.stringify(locked.body));
  const forAda = ((await capability("drive.access.get", { id: file }, ada)).body.settings as SettingInEffect[]).find((setting) => setting.key === "take_out")!;
  assert.deepEqual([forAda.value, forAda.byAdministrator?.id, forAda.locked?.reason], ["manager", "hedy", "Pay data stays in the workspace"]);
  const refused = await capability("drive.access.settings.update", { id: file, key: "take_out", value: "viewer", expectedVersion: forAda.version }, ada);
  assert.deepEqual([refused.status, refused.body.message], [403, "An administrator locked this setting: Pay data stays in the workspace"]);
  // An earlier version is refused too: the lock was read at another one.
  assert.equal((await capability("drive.admin.setting.change", { id: file, key: "take_out", value: "editor", expectedVersion: 0 }, hedy)).status, 409);

  // She removes Grace's access, and hands the file to Bob; Ada keeps editing it, and Hedy still cannot open it.
  assert.equal((await capability("drive.admin.access.revoke", { id: file, subject: { kind: "user", id: "grace" } }, hedy)).status, 200);
  assert.equal((await capability("drive.admin.file.transfer", { id: file, to: "nobody" }, hedy)).status, 400);
  const handed = await capability("drive.admin.file.transfer", { id: file, to: "bob" }, hedy);
  assert.deepEqual([handed.status, handed.body.owner?.id], [200, "bob"]);
  const after = (await capability("drive.admin.file.get", { id: file }, hedy)).body.access;
  assert.deepEqual([after.owner, after.grants.map((grant: { subject: { id: string }; role: string }) => `${grant.subject.id} ${grant.role}`)], ["bob", ["ada editor"]]);
  assert.equal((await call("GET", `/workspace-api/files/${file}/content`, undefined, hedy)).status, 404);

  // Each look and each change is in the organization's audit log, under Hedy's name.
  const audit = (await capability("admin.audit.list", {}, hedy)).body as { capability: string; actor: { id: string }; outcome: string }[];
  const hers = audit.filter((record) => record.actor.id === "hedy" && record.capability.startsWith("drive.admin."));
  for (const id of ["drive.admin.file.search", "drive.admin.file.get", "drive.admin.setting.change", "drive.admin.access.revoke", "drive.admin.file.transfer"]) {
    assert.ok(hers.some((record) => record.capability === id), `${id} is in the audit log`);
  }
});
