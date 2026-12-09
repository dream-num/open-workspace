import assert from "node:assert/strict";
import { test } from "node:test";
import type { DirectoryCard } from "@open-workspace/core/people";
import { personActions, registerPersonAction } from "./actions.ts";

test("personActions hides active-only actions for departed and erased members while keeping allowDeparted actions (OFF2)", () => {
  registerPersonAction({
    id: "test.active.only",
    label: "test.active",
    order: 10,
    run() {},
  });
  registerPersonAction({
    id: "test.history.allowed",
    label: "test.history",
    order: 20,
    allowDeparted: true,
    run() {},
  });

  const active: DirectoryCard = { kind: "person", id: "ada", name: "Ada Lovelace", memberState: "active" };
  const departed: DirectoryCard = { kind: "person", id: "bob", name: "Bob Former", memberState: "departed", departedAt: 1_700_000_000_000 };
  const erased: DirectoryCard = { kind: "person", id: "carol", name: "Former user", memberState: "erased", departedAt: 1_700_000_000_000 };

  assert.deepEqual(personActions(active).map((a) => a.id), ["test.active.only", "test.history.allowed"]);
  assert.deepEqual(personActions(departed).map((a) => a.id), ["test.history.allowed"]);
  assert.deepEqual(personActions(erased).map((a) => a.id), ["test.history.allowed"]);
});
