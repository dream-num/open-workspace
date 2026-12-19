import assert from "node:assert/strict";
import { test } from "node:test";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { createProjectCommunicationPicker } from "./project-communication.ts";

test("project-communication registers, avoids spurious notifications, guards stale disposers and async rejections", async () => {
  let active = false;
  const { hasProjectCommunicationPicker, openProjectCommunicationPicker, registerProjectCommunicationPicker, subscribeProjectCommunicationPicker } = createProjectCommunicationPicker(() => active);
  assert.equal(hasProjectCommunicationPicker(), false);

  const target: PinnedAnchor = {
    resource: { workspace: "acme", type: "chat.message", id: "msg-1" },
    anchor: { kind: "message", conversation: "conv-1", quote: { exact: "Ship Option B" } },
  };
  assert.equal(openProjectCommunicationPicker(target), false);

  let notifications = 0;
  const unsubscribe = subscribeProjectCommunicationPicker(() => { notifications += 1; });

  // Setting undefined while already undefined emits no spurious notification.
  const noopDispose = registerProjectCommunicationPicker(undefined);
  assert.equal(notifications, 0);
  noopDispose();
  assert.equal(notifications, 0);

  const received: PinnedAnchor[] = [];
  const disposeA = registerProjectCommunicationPicker((t) => { received.push(t); });

  assert.equal(hasProjectCommunicationPicker(), false);
  assert.equal(openProjectCommunicationPicker(target), false);
  active = true;
  assert.equal(hasProjectCommunicationPicker(), true);
  assert.equal(notifications, 1);
  assert.equal(openProjectCommunicationPicker(target), true);
  assert.equal(openProjectCommunicationPicker({ ...target, anchor: { kind: "file" } }), false);
  assert.deepEqual(received, [target]);

  // Replacing with an async rejecting handler: stale disposeA must NOT clear handlerB, and rejection must not go unhandled.
  const disposeB = registerProjectCommunicationPicker(async () => {
    throw new Error("picker closed");
  });
  assert.equal(notifications, 2);
  disposeA();
  assert.equal(hasProjectCommunicationPicker(), true);
  assert.equal(openProjectCommunicationPicker(target), true);
  await new Promise((resolve) => setTimeout(resolve, 10));

  disposeB();
  assert.equal(hasProjectCommunicationPicker(), false);
  assert.equal(notifications, 3);
  unsubscribe();
});
