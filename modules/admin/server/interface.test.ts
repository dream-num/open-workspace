import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { InstalledInterfaceMeta } from "@open-workspace/core/interface";
import { interfaceKeys } from "@open-workspace/server-core/config/interface";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { organizationSettings } from "@open-workspace/server-core/config/platform";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { interfaceService, type AccountAppearanceView, type AdminInterfaceView } from "./interface.ts";

const installed: readonly InstalledInterfaceMeta[] = [
  {
    id: "google",
    name: "Google Workspace",
    description: "Default layout",
    defaultPalette: "default",
    palettes: [{ id: "default", label: "Default", swatch: "#0b57d0" }],
    themeColor: { light: "#f8fafd", dark: "#131314" },
  },
  {
    id: "slack",
    name: "Slack",
    description: "Rail + sidebar layout",
    defaultPalette: "blue",
    palettes: [
      { id: "blue", label: "Blue", swatch: "#1d3c5c", darkSwatch: "#0f2236" },
      { id: "slate", label: "Slate", swatch: "#f0f1f3", darkSwatch: "#191b1e" },
      { id: "emerald", label: "Emerald", swatch: "#124234", darkSwatch: "#0b241d" },
      { id: "plum", label: "Plum", swatch: "#3f0e40", darkSwatch: "#1c081d" },
    ],
    themeColor: { light: "#1d3c5c", dark: "#0f2236" },
  },
];

function as(role: "owner" | "admin" | "member" | "guest", workspace = "org-a", user = "ada"): ExecutionContext {
  return {
    workspace,
    actor: { id: user, name: user, kind: "person" },
    role,
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-1",
  };
}

function harness(packs = installed, variables: Record<string, string> = {}) {
  const published: Array<{ workspace: string; type: string; subject?: string; data: unknown }> = [];
  const events = {
    async publish(context: ExecutionContext, type: string, data: unknown, opts?: { subject?: string }) {
      published.push({ workspace: context.workspace, type, subject: opts?.subject, data });
      return {};
    },
  } as unknown as Events;
  const repository = memoryConfig();
  const configuration = createConfiguration({
    definitions: organizationSettings,
    deployment: loadDeployment(organizationSettings, variables),
    repository,
    secrets: sealedSecrets(repository, Buffer.alloc(32)),
  });
  const service = interfaceService({ configuration, installed: packs, events });
  const run = async <T,>(id: string, input: object, ctx: ExecutionContext): Promise<T> => {
    const cap = service.capabilities.find((entry) => entry.definition.id === id);
    assert.ok(cap, `capability ${id} must exist`);
    return (await cap.run(input as never, ctx)) as T;
  };
  return { configuration, published, run };
}

const refused = (code: string) => (error: unknown) => isWorkspaceError(error) && error.code === code;

test("AC2/AC9: org administrator selects Slack for org-a while org-b stays Google and live event broadcasts to org-a", async () => {
  const { published, run } = harness();
  const initialA = await run<AdminInterfaceView>("admin.interface.get", {}, as("member", "org-a"));
  assert.equal(initialA.effective.pack, "google");
  assert.equal(initialA.installed.length, 2);

  // Members cannot change organization interface pack.
  await assert.rejects(
    run("admin.interface.update", { pack: { value: "slack", expectedVersion: 0 } }, as("member", "org-a")),
    refused("forbidden"),
  );

  // Admin switches org-a to Slack + emerald palette.
  const updatedA = await run<AdminInterfaceView>(
    "admin.interface.update",
    {
      expectedWorkspace: "org-a",
      pack: { value: "slack", expectedVersion: 0 },
      palette: { value: "emerald", expectedVersion: 0 },
    },
    as("admin", "org-a"),
  );
  assert.equal(updatedA.effective.pack, "slack");
  assert.equal(updatedA.effective.palette, "emerald");
  assert.equal(updatedA.parts.pack.version, 1);

  // org-b remains untouched on Google.
  const orgB = await run<AdminInterfaceView>("admin.interface.get", {}, as("member", "org-b"));
  assert.equal(orgB.effective.pack, "google");

  // Live event carries subject = workspace id so active non-guest members of org-a receive it.
  assert.equal(published.length, 1);
  assert.equal(published[0].type, "admin.interface.changed");
  assert.equal(published[0].subject, "org-a");
  assert.deepEqual(published[0].data, {
    pack: "slack",
    palette: "emerald",
    paletteLocked: false,
    parts: ["pack", "palette"],
  });
});

test("AC3: deployment with only Google installed refuses Slack with a clear reason", async () => {
  const { run } = harness([installed[0]]);
  await assert.rejects(
    run("admin.interface.update", { pack: { value: "slack", expectedVersion: 0 } }, as("admin", "org-a")),
    (error: unknown) => isWorkspaceError(error) && error.code === "invalid_input" && /not installed/i.test(error.message),
  );
});

test("AC4: configuration service refuses user, department, and group writes to workspace.interface.pack", async () => {
  const { configuration } = harness();
  for (const scope of ["user", "department", "group"] as const) {
    await assert.rejects(
      configuration.change(interfaceKeys.pack, scope, { organization: "org-a", user: "ada", department: "eng", group: "g1" }, {
        value: "slack",
        expectedVersion: 0,
        actor: "ada",
      }),
      refused("forbidden"),
      `workspace.interface.pack must refuse ${scope} scope`,
    );
  }
});

test("AC8: members change personal theme and unlocked palette, but organization lock blocks palette override", async () => {
  const { run } = harness();
  await run("admin.interface.update", { pack: { value: "slack", expectedVersion: 0 }, palette: { value: "blue", expectedVersion: 0 } }, as("admin", "org-a"));

  // Unlocked: member sets dark theme + plum palette.
  const mine = await run<AccountAppearanceView>("admin.appearance.update", { theme: "dark", palette: "plum" }, as("member", "org-a", "lee"));
  assert.equal(mine.theme, "dark");
  assert.equal(mine.palette, "plum");
  assert.equal(mine.paletteLocked, false);

  // Admin locks palette to slate.
  await run("admin.interface.update", { palette: { value: "slate", lock: "Brand policy", expectedVersion: 1 } }, as("admin", "org-a"));
  const afterLock = await run<AccountAppearanceView>("admin.appearance.get", {}, as("member", "org-a", "lee"));
  assert.equal(afterLock.palette, "slate");
  assert.equal(afterLock.paletteLocked, true);

  // Member can still change light/dark theme, but palette override is refused with forbidden.
  const themeOnly = await run<AccountAppearanceView>("admin.appearance.update", { theme: "light" }, as("member", "org-a", "lee"));
  assert.equal(themeOnly.theme, "light");
  await assert.rejects(
    run("admin.appearance.update", { palette: "emerald" }, as("member", "org-a", "lee")),
    refused("forbidden"),
  );
});
