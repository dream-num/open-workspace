import assert from "node:assert/strict";
import { test } from "node:test";
import { badgeSizeFor, COMPOSITE_MIN_SIZE, ownerInitialOf, resolveAgentAvatarModel } from "./agent-avatar-logic.ts";

test("personal agent >= 24px renders composite owner circle with bottom-right AgentFace badge", () => {
  const model = resolveAgentAvatarModel({
    agentId: "agent-ada",
    agentName: "Mochi",
    size: 32,
    owner: { kind: "person", id: "ada", name: "Ada Lovelace", picture: "/avatars/ada.png", state: "active" },
  });
  assert.equal(model.composite, true);
  assert.equal(model.ownerKind, "person");
  assert.equal(model.ownerImage, "/avatars/ada.png");
  assert.equal(model.ownerInitial, "A");
  assert.equal(model.departed, false);
  assert.equal(model.erased, false);
  assert.equal(model.stillFace, false);
  assert.equal(model.badgeSize, badgeSizeFor(32));
  assert.ok(model.badgeSize >= 14);
});

test("the round badge is half the avatar with a 14px floor, and the face fills it", () => {
  for (const [size, badge] of [[24, 14], [28, 14], [32, 16], [40, 20], [64, 32], [96, 48]] as const) {
    assert.equal(badgeSizeFor(size), badge, `badge for ${size}px`);
    const model = resolveAgentAvatarModel({ agentId: "svc-atlas", agentName: "Atlas", size, owner: { kind: "organization", name: "Acme" } });
    assert.equal(model.badgeSize, badge);
    assert.equal(model.badgeFaceSize, model.badgeSize);
  }
});

test("organization agent uses Admin Brand mark when configured and falls back to org initial", () => {
  const withMark = resolveAgentAvatarModel({
    agentId: "svc-atlas",
    agentName: "Atlas",
    size: 32,
    owner: { kind: "organization", name: "Acme Corp" },
    brandMarkUrl: "/workspace-api/brand/mark.png",
  });
  assert.equal(withMark.composite, true);
  assert.equal(withMark.ownerKind, "organization");
  assert.equal(withMark.ownerImage, "/workspace-api/brand/mark.png");
  assert.equal(withMark.ownerInitial, "A");

  const withoutMark = resolveAgentAvatarModel({
    agentId: "svc-atlas",
    agentName: "Atlas",
    size: 32,
    owner: { kind: "organization" },
    organizationName: "Univer",
  });
  assert.equal(withoutMark.composite, true);
  assert.equal(withoutMark.ownerImage, undefined);
  assert.equal(withoutMark.ownerInitial, "U");
});

test("departed and erased owners degrade safely and freeze AgentFace animation", () => {
  const departed = resolveAgentAvatarModel({
    agentId: "agent-ada",
    agentName: "Mochi",
    size: 36,
    owner: { kind: "person", id: "ada", name: "Ada Lovelace", picture: "/avatars/ada.png", state: "departed" },
  });
  assert.equal(departed.composite, true);
  assert.equal(departed.departed, true);
  assert.equal(departed.erased, false);
  assert.equal(departed.stillFace, true);
  assert.equal(departed.ownerImage, "/avatars/ada.png");

  const erased = resolveAgentAvatarModel({
    agentId: "agent-ada",
    agentName: "Mochi",
    size: 36,
    owner: { kind: "person", id: "ada", name: "Ada Lovelace", picture: "/avatars/ada.png", state: "erased" },
  });
  assert.equal(erased.composite, true);
  assert.equal(erased.departed, true);
  assert.equal(erased.erased, true);
  assert.equal(erased.stillFace, true);
  assert.equal(erased.ownerImage, undefined);
  assert.equal(erased.ownerName, undefined);
  assert.equal(ownerInitialOf(erased.ownerName), "?");
});

test("tiny avatar sizes (< 24px) or absent owner fall back to standalone AgentFace", () => {
  const tiny = resolveAgentAvatarModel({
    agentId: "agent-ada",
    agentName: "Mochi",
    size: COMPOSITE_MIN_SIZE - 4,
    owner: { kind: "person", id: "ada", name: "Ada Lovelace" },
  });
  assert.equal(tiny.composite, false);

  const noOwner = resolveAgentAvatarModel({
    agentId: "agent-ada",
    agentName: "Mochi",
    size: 32,
  });
  assert.equal(noOwner.composite, false);
});
