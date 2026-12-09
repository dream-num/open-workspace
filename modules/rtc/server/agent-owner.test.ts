import assert from "node:assert/strict";
import { test } from "node:test";
import type { ParticipantView } from "@open-workspace/core/call";
import { enrichParticipantViews } from "./call-service.ts";

const ADA_PICTURE = "https://avatar.example.test/ada.png";

test("enrichParticipantViews populates ownerPicture, ownerState, and fallback forName via memberDisplay and people (AGV1)", async () => {
  const base: ParticipantView[] = [
    {
      id: "p-active",
      user: { id: "agent-ada", name: "Mochi · Ada's agent" },
      kind: "agent",
      agent: { of: "ada", hosting: true, role: "host", appointedBy: "ada" },
      role: "cohost",
      admission: "admitted",
      endpoints: [],
      stopped: { audio: false, video: false, screen: false },
    },
    {
      id: "p-departed",
      user: { id: "agent-bob", name: "Pico · Bob's agent" },
      kind: "agent",
      agent: { of: "bob", forName: "Bob Kahn", hosting: false, role: "attending", appointedBy: "bob" },
      role: "participant",
      admission: "admitted",
      endpoints: [],
      stopped: { audio: false, video: false, screen: false },
    },
    {
      id: "p-org",
      user: { id: "svc-atlas", name: "Atlas" },
      kind: "agent",
      agent: { of: "olive", hosting: true, role: "host", organizationAgent: true },
      role: "cohost",
      admission: "admitted",
      endpoints: [],
      stopped: { audio: false, video: false, screen: false },
    },
  ];

  const enriched = await enrichParticipantViews("default", base, {
    async people(_ws, ids) {
      return ids.includes("ada") ? [{ id: "ada", name: "Ada Lovelace", picture: ADA_PICTURE }] : [];
    },
    async memberDisplay(_ws, ids) {
      const map = new Map();
      if (ids.includes("bob")) {
        map.set("bob", { userId: "bob", name: "Bob Kahn", state: "departed" as const });
      }
      return map;
    },
  });

  assert.equal(enriched[0]!.agent?.forName, "Ada Lovelace");
  assert.equal(enriched[0]!.agent?.ownerPicture, ADA_PICTURE);
  assert.equal(enriched[0]!.agent?.ownerState, undefined);

  assert.equal(enriched[1]!.agent?.forName, "Bob Kahn");
  assert.equal(enriched[1]!.agent?.ownerPicture, undefined);
  assert.equal(enriched[1]!.agent?.ownerState, "departed");

  assert.equal(enriched[2]!.agent?.organizationAgent, true);
  assert.equal(enriched[2]!.agent?.ownerPicture, undefined);
});
