import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ResolvedCard } from "@open-workspace/core/resource-links";
import {
  ResourceCardBodySlot,
  ResourceCardSlot,
  registerResourceCardBody,
  registerResourceCardRenderer,
} from "./resource-card-slot.ts";

const sampleEventCard: ResolvedCard = {
  ref: { workspace: "org-1", type: "calendar.event", id: "ev-1" },
  state: "ok",
  kind: "event",
  name: "Quarterly Review",
  owner: { id: "u1", name: "Ada", isCaller: true },
  activity: { savedAt: 1000 },
  reader: { role: "manager", canShare: true, canManage: true },
  summarize: false,
};

test("ResourceCardBodySlot delegates custom types to registered renderers and falls back cleanly", () => {
  const before = renderToStaticMarkup(
    createElement(ResourceCardBodySlot, { card: sampleEventCard, fallback: createElement("div", null, "default-body") }),
  );
  assert.equal(before, "<div>default-body</div>");

  const dispose = registerResourceCardBody("calendar.event", ({ card }) =>
    createElement("section", { "data-kind": "event" }, card.state === "ok" ? card.name : ""),
  );
  try {
    const html = renderToStaticMarkup(
      createElement(ResourceCardBodySlot, { card: sampleEventCard, fallback: createElement("div", null, "default-body") }),
    );
    assert.equal(html, '<section data-kind="event">Quarterly Review</section>');
  } finally {
    dispose();
  }
});

test("ResourceCardSlot renders registered top-level card component", () => {
  assert.equal(renderToStaticMarkup(createElement(ResourceCardSlot, { card: sampleEventCard })), "");
  const dispose = registerResourceCardRenderer(({ card }) =>
    createElement("article", null, card.state === "ok" ? card.name : card.state),
  );
  try {
    const html = renderToStaticMarkup(createElement(ResourceCardSlot, { card: sampleEventCard }));
    assert.equal(html, "<article>Quarterly Review</article>");
  } finally {
    dispose();
  }
});
