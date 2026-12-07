import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  agentCall,
  appendAgentUserAgent,
  appendAgentUserAgentFromHeaders,
  auditActorAttribution,
  opaqueMemberRef,
  outboundAgentHeaders,
} from "./agents.ts";

function baseContext(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    workspace: "ws-acme",
    actor: { id: "user-ada", name: "Ada", kind: "person" },
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-1",
    ...overrides,
  };
}

test("direct human execution emits actedBy=person, empty outbound headers, and unaltered User-Agent", () => {
  const ctx = baseContext();
  assert.equal(agentCall(ctx), false);
  assert.deepEqual(auditActorAttribution(ctx), { actedBy: "person" });
  assert.deepEqual(outboundAgentHeaders(ctx), {});
  assert.equal(appendAgentUserAgent("OpenWorkspace-Flows/1.0", ctx), "OpenWorkspace-Flows/1.0");
  assert.equal(appendAgentUserAgentFromHeaders("OpenWorkspace-Flows/1.0", {}), "OpenWorkspace-Flows/1.0");
});

test("secretary acting on a person's behalf emits explicit agent attribution and opaque on-behalf-of ref", () => {
  const ctx = baseContext({
    actor: { id: "user-ada", name: "Ada", kind: "person", agent: { id: "agent-mochi", name: "Mochi" } },
  });
  assert.equal(agentCall(ctx), true);
  assert.deepEqual(auditActorAttribution(ctx), {
    actedBy: "agent",
    agentKind: "secretary",
    onBehalfOfUserId: "user-ada",
  });
  const headers = outboundAgentHeaders(ctx);
  assert.equal(headers["X-Open-Workspace-Acted-By"], "agent");
  assert.equal(headers["X-Open-Workspace-Agent-Kind"], "secretary");
  assert.equal(headers["X-Open-Workspace-On-Behalf-Of"], opaqueMemberRef("ws-acme", "user-ada"));
  assert.doesNotMatch(headers["X-Open-Workspace-On-Behalf-Of"], /user-ada|Ada/i);
  assert.match(headers["X-Open-Workspace-On-Behalf-Of"], /^member:[0-9a-f]{16}$/);
  assert.equal(
    appendAgentUserAgent("OpenWorkspace-Flows/1.0", ctx),
    "OpenWorkspace-Flows/1.0 (OpenWorkspace-Agent/secretary)",
  );
  assert.equal(
    appendAgentUserAgentFromHeaders("OpenWorkspace-Webhooks/1.0", headers),
    "OpenWorkspace-Webhooks/1.0 (OpenWorkspace-Agent/secretary)",
  );
});

test("autonomous workspace_agent, delegated_app, automation flowStep, and service_account classify distinctly", () => {
  const autonomous = baseContext({
    actor: { id: "user-ada", name: "Ada", kind: "person", agent: { id: "agent-mochi", name: "Mochi", onItsOwn: true } },
  });
  assert.deepEqual(auditActorAttribution(autonomous), {
    actedBy: "agent",
    agentKind: "workspace_agent",
    onBehalfOfUserId: "user-ada",
  });
  assert.equal(outboundAgentHeaders(autonomous)["X-Open-Workspace-Agent-Kind"], "workspace_agent");

  const delegated = baseContext({
    delegation: { client: "cli-ext", name: "External Agent", grant: "grant-1" },
  });
  assert.deepEqual(auditActorAttribution(delegated), {
    actedBy: "agent",
    agentKind: "delegated_app",
    onBehalfOfUserId: "user-ada",
  });
  assert.equal(outboundAgentHeaders(delegated)["X-Open-Workspace-Agent-Kind"], "delegated_app");

  const flowCtx = baseContext({
    channel: "automation",
    flowStep: { file: "flow-1" },
  });
  assert.deepEqual(auditActorAttribution(flowCtx), {
    actedBy: "agent",
    agentKind: "automation",
    onBehalfOfUserId: "user-ada",
  });
  assert.equal(outboundAgentHeaders(flowCtx)["X-Open-Workspace-Agent-Kind"], "automation");

  const serviceCtx = baseContext({
    actor: { id: "svc-ops", name: "Ops Bot", kind: "service" },
  });
  assert.deepEqual(auditActorAttribution(serviceCtx), {
    actedBy: "agent",
    agentKind: "service_account",
  });
  const svcHeaders = outboundAgentHeaders(serviceCtx);
  assert.equal(svcHeaders["X-Open-Workspace-Acted-By"], "agent");
  assert.equal(svcHeaders["X-Open-Workspace-Agent-Kind"], "service_account");
  assert.equal(svcHeaders["X-Open-Workspace-On-Behalf-Of"], undefined);
});

test("opaqueMemberRef is deterministic per workspace and isolated across workspaces", () => {
  const a1 = opaqueMemberRef("ws-1", "user-ada");
  const a2 = opaqueMemberRef("ws-1", "user-ada");
  const b1 = opaqueMemberRef("ws-2", "user-ada");
  assert.equal(a1, a2);
  assert.notEqual(a1, b1);
});
