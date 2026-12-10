import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { verifyCapture } from "./capture.mjs";

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "capture-check-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("the calls are allowed in client-core's three folders and refused everywhere else", () => {
  const root = tree({
    "platform/client-core/src/capture/index.ts": "navigator.mediaDevices.getDisplayMedia({});",
    "platform/client-core/src/recorder/index.ts": "new MediaRecorder(stream);",
    "platform/client-core/src/floating/index.ts": "window.documentPictureInPicture.requestWindow();",
    "modules/chat/client/Composer.tsx": "const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });",
    "modules/meet/client/Room.tsx": "video.requestPictureInPicture();\nconst r = new MediaRecorder(s);",
    "modules/meet/client/ok.ts": "// getDisplayMedia is reached through the capture source.\n/* new MediaRecorder lives in client-core */\nexport const x = 1;",
    "modules/meet/client/call/devices.test.ts": "navigator.mediaDevices.getDisplayMedia({});",
  });
  try {
    const { problems } = verifyCapture(root);
    assert.deepEqual(problems.map((problem) => problem.split(";")[0]).sort(), [
      "modules/chat/client/Composer.tsx:1 calls getDisplayMedia",
      "modules/meet/client/Room.tsx:1 calls requestPictureInPicture",
      "modules/meet/client/Room.tsx:2 calls MediaRecorder",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("this repository holds the rule", () => {
  assert.deepEqual(verifyCapture().problems, []);
});
