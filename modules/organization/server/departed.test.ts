import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { createDepartedMembers, DEPARTED_SHOW_AVATAR_SETTING } from "./departed.ts";
import { memoryOrganization } from "./memory.ts";
import { peopleDirectory } from "./people.ts";

const ctx = (id: string, role: ExecutionContext["role"] = "owner"): ExecutionContext => ({
  workspace: "default",
  role,
  actor: { id, name: id, kind: "person" },
  scopes: ["read", "write"],
  channel: "page",
  requestId: "req-off1",
});

test("memberDisplay resolves active, suspended, departed, and erased members honoring organization.departed.showAvatar", async () => {
  const repository = memoryOrganization([
    { id: "ada", name: "Ada Lovelace", email: "ada@example.com", picture: "https://cdn.example/ada.png" },
    { id: "grace", name: "Grace Hopper", email: "grace@example.com", picture: "https://cdn.example/grace.png" },
    { id: "sam", name: "Sam Suspended", email: "sam@example.com", picture: "https://cdn.example/sam.png" },
    { id: "eve", name: "Eve Erased", email: "eve@example.com", picture: "https://cdn.example/eve.png" },
  ]);
  await repository.putMember("default", "ada", "owner", "active", "test", 1);
  await repository.putMember("default", "grace", "member", "active", "test", 1);
  await repository.putMember("default", "sam", "member", "suspended", "test", 1);
  await repository.putMember("default", "eve", "member", "active", "test", 1);

  await repository.createDepartment({
    id: "d-eng",
    workspaceId: "default",
    parentId: null,
    name: "Engineering",
    sortOrder: 0,
    path: "/d-eng/",
    state: "active",
    createdAt: 1,
    updatedAt: 1,
    version: 1,
  });
  await repository.setMemberDepartments("default", "ada", "d-eng", [], 1);
  await repository.setMemberDepartments("default", "grace", "d-eng", [], 1);
  await repository.updateMemberProfile("default", "grace", { title: "Staff Engineer" });

  let showAvatarSetting = true;
  const configuration = {
    value: async (key: string) => (key === DEPARTED_SHOW_AVATAR_SETTING ? showAvatarSetting : undefined),
  } as unknown as ConfigurationService;

  const departed = createDepartedMembers({ repository, configuration, now: () => 5000 });
  const byId = new Map(departed.capabilities.map((c) => [c.definition.id, c]));

  await byId.get("organization.member.offboard")!.run({ userId: "grace" }, ctx("ada"));
  await byId.get("organization.member.offboard")!.run({ userId: "eve" }, ctx("ada"));
  await byId.get("organization.member.erase")!.run({ userId: "eve", confirm: true }, ctx("ada"));

  const shown = await departed.memberDisplay("default", ["ada", "sam", "grace", "eve", "missing"]);
  assert.equal(shown.size, 4);
  const labels = await departed.memberLabels("default", ["ada", "sam", "grace", "eve", "missing", "ada"]);
  assert.deepEqual([...labels.roles.keys()], ["ada"]);
  assert.equal(labels.displays.get("ada")?.departmentPath, undefined);
  for (const id of ["sam", "grace", "eve"]) assert.deepEqual(labels.displays.get(id), shown.get(id));
  assert.deepEqual(shown.get("ada"), {
    userId: "ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
    picture: "https://cdn.example/ada.png",
    state: "active",
    departmentPath: "/Engineering",
  });
  assert.deepEqual(shown.get("sam"), {
    userId: "sam",
    name: "Sam Suspended",
    email: "sam@example.com",
    picture: "https://cdn.example/sam.png",
    state: "suspended",
  });
  assert.deepEqual(shown.get("grace"), {
    userId: "grace",
    name: "Grace Hopper",
    email: "grace@example.com",
    picture: "https://cdn.example/grace.png",
    state: "departed",
    departedAt: 5000,
    title: "Staff Engineer",
    departmentPath: "/Engineering",
  });
  assert.deepEqual(shown.get("eve"), {
    userId: "eve",
    name: "Former user",
    state: "erased",
    departedAt: 5000,
  });

  // Disable departed avatar display: departed member omits picture while active keeps picture.
  showAvatarSetting = false;
  const hidden = await departed.memberDisplay("default", ["ada", "grace", "eve"]);
  assert.equal(hidden.get("ada")?.picture, "https://cdn.example/ada.png");
  assert.equal(hidden.get("grace")?.picture, undefined);
  assert.equal(hidden.get("eve")?.picture, undefined);
  const masked = await departed.memberLabels("default", ["ada", "grace", "eve"]);
  assert.equal(masked.displays.get("ada")?.picture, "https://cdn.example/ada.png");
  assert.equal(masked.displays.get("grace")?.picture, undefined);
  assert.equal(masked.displays.get("eve")?.picture, undefined);

  // Directory agent entries include face, ofPicture, and ofState for active, departed, and erased owners.
  const directory = peopleDirectory(repository, {
    places: () => [],
    agents: () => [{
      module: "copilot",
      agents: async () => [
        { id: "agent-ada", name: "AdaBot", of: "ada", face: { shape: "cloud", color: "#1a73e8", eyes: "#ffffff" } },
        { id: "agent-grace", name: "GraceBot", of: "grace", face: { shape: "ghost", color: "#34a853", eyes: "#ffffff" } },
        { id: "agent-eve", name: "EveBot", of: "eve", face: { shape: "cat", color: "#ea4335", eyes: "#ffffff" } },
      ],
    }],
    showDepartedAvatar: async () => showAvatarSetting,
  });

  const searchAgents = await directory.search({ kinds: ["agent"] }, ctx("ada"));
  assert.equal(searchAgents.results.length, 1, "only active owners' agents appear in search");
  assert.deepEqual(searchAgents.results[0], {
    kind: "agent",
    id: "agent-ada",
    name: "AdaBot",
    of: "ada",
    ofName: "Ada Lovelace",
    ofPicture: "https://cdn.example/ada.png",
    ofState: "active",
    face: { shape: "cloud", color: "#1a73e8", eyes: "#ffffff" },
    rank: "directory",
  });

  const resolvedAgents = await directory.get({ ids: ["agent-ada", "agent-grace", "agent-eve"] }, ctx("ada"));
  assert.equal(resolvedAgents.people.length, 3);
  assert.equal(resolvedAgents.people[1].ofState, "departed");
  assert.equal(resolvedAgents.people[1].ofPicture, undefined, "showAvatarSetting=false hides departed owner's photo");
  assert.deepEqual(resolvedAgents.people[1].face, { shape: "ghost", color: "#34a853", eyes: "#ffffff" });
  assert.equal(resolvedAgents.people[2].ofState, "erased");
  assert.equal(resolvedAgents.people[2].ofName, "Former user");
  assert.equal(resolvedAgents.people[2].ofPicture, undefined);
});
