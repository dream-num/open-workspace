import assert from "node:assert/strict";
import { test } from "node:test";
import type { DirectoryCard } from "@open-workspace/core/people";
import { personActions, personSections, registerPersonAction, registerPersonSection } from "./actions.ts";

test("personActions and personSections hide active-only entries for departed and erased members while keeping allowDeparted entries (OFF2)", async () => {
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
    async available(entry) {
      return entry.id === "bob";
    },
    run() {},
  });
  registerPersonSection({
    id: "test.section.active",
    order: 10,
    Component: () => null,
  });
  registerPersonSection({
    id: "test.section.departed",
    order: 20,
    allowDeparted: true,
    Component: () => null,
  });

  const active: DirectoryCard = { kind: "person", id: "ada", name: "Ada Lovelace", memberState: "active" };
  const departed: DirectoryCard = { kind: "person", id: "bob", name: "Bob Former", memberState: "departed", departedAt: 1_700_000_000_000 };
  const erased: DirectoryCard = { kind: "person", id: "carol", name: "Former user", memberState: "erased", departedAt: 1_700_000_000_000 };

  assert.deepEqual(personActions(active).map((a) => a.id), ["test.active.only", "test.history.allowed"]);
  assert.deepEqual(personActions(departed).map((a) => a.id), ["test.history.allowed"]);
  assert.deepEqual(personActions(erased).map((a) => a.id), ["test.history.allowed"]);

  const historyAction = personActions(departed)[0]!;
  assert.equal(await historyAction.available?.(departed), true);
  assert.equal(await historyAction.available?.(erased), false);

  assert.deepEqual(personSections(active).map((s) => s.id), ["test.section.active", "test.section.departed"]);
  assert.deepEqual(personSections(departed).map((s) => s.id), ["test.section.departed"]);
  assert.deepEqual(personSections(erased).map((s) => s.id), ["test.section.departed"]);
});
