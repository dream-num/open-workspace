import assert from "node:assert/strict";
import { test } from "node:test";
import { aiopsCapabilities, type EmergencyStopState } from "@open-workspace/core/aiops";
import type { ExecutionContext } from "@open-workspace/core/context";
import { Unrecorded } from "@open-workspace/server-core/audit";
import type { AiopsRepository } from "@open-workspace/server-core/aiops";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { aiopsService } from "./aiops.ts";

/*
 * Targeted unit regression tests for Part O AIOps (BP63) security invariants.
 */

test("Finding #7: recordedFirst fails closed BEFORE mutating emergency stop state when audit is unavailable", async () => {
  let saveCalls = 0;
  const repo = {
    getEmergencyStop: async () => undefined,
    saveEmergencyStop: async (state: EmergencyStopState) => {
      saveCalls++;
      return state;
    },
  } as unknown as AiopsRepository;

  const configRepo = memoryConfig();
  const configuration = createConfiguration({
    definitions: [],
    repository: configRepo,
    secrets: sealedSecrets(configRepo, Buffer.alloc(32)),
    deployment: { values: new Map(), unknown: [] },
  });

  // No `audit` repository bound: recordedFirst callers MUST fail before saveEmergencyStop runs.
  const service = aiopsService({
    repository: repo,
    configuration,
  });

  const delegatedAdminCtx: ExecutionContext = {
    workspace: "default",
    role: "owner",
    actor: { kind: "person", id: "ada", name: "Ada" },
    delegation: { client: "ops-cli", name: "Ops CLI", grant: "g-1", administer: true },
    channel: "http",
    requestId: "req-unrecorded-1",
    scopes: ["read", "write", "admin"],
  };

  const activateCap = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.emergencyStopActivate.id)!;
  const liftCap = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.emergencyStopLift.id)!;

  await assert.rejects(
    async () => activateCap.run({ reason: "Incident test" }, delegatedAdminCtx),
    (err: unknown) => err instanceof Unrecorded && err.changed === false,
  );
  assert.equal(saveCalls, 0, "emergencyStopActivate must not mutate DB before audit availability check");

  await assert.rejects(
    async () => liftCap.run({ note: "Cleared" }, delegatedAdminCtx),
    (err: unknown) => err instanceof Unrecorded && err.changed === false,
  );
  assert.equal(saveCalls, 0, "emergencyStopLift must not mutate DB before audit availability check");
});
