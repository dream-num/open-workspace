import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createResourceLinks } from "@open-workspace/server-core/resource-links";
import { officeResourceLinkResolver, officeResourceLinks } from "./resource-links.ts";

const ORIGIN = "https://workspace.example.test";

const ctx = (userId: string, workspace = "org-1"): ExecutionContext => ({
  workspace,
  actor: { id: userId, name: userId, kind: "person" },
  role: "member",
  scopes: ["read"],
  channel: "page",
  requestId: "req-office-1",
});

test("Office resource links parse sheet/slide/doc deep links with targets and delegate resolution while keeping restricted readers isolated (CHAT-129)", async () => {
  const links = createResourceLinks(ORIGIN);

  // Stub Drive resolver to verify delegation without importing Drive.
  links.register({
    declaration: {
      module: "drive",
      patterns: ["/d/:file", "#/file/:file"],
      types: ["drive.file"],
    },
    async resolve(context, items) {
      return items.map((item) => {
        if (item.ref.id === "sheet-1" && context.actor.id === "ada") {
          return {
            ref: item.ref,
            state: "ok" as const,
            kind: "sheet" as const,
            name: "Q1 Forecast",
            cover: { unit: "sheet" as const, savedAt: 1700 },
            owner: { id: "ada", name: "Ada", isCaller: true },
            activity: { savedAt: 1700 },
            reader: { role: "manager" as const, canShare: true, canManage: true },
            summarize: true,
          };
        }
        return { ref: item.ref, state: "restricted" as const, canRequestAccess: true };
      });
    },
  });

  links.register(officeResourceLinkResolver({ resourceLinks: links }));
  assert.equal(officeResourceLinks.patterns.length, 9);

  // Target-bearing patterns win over plain #/file/:file due to query specificity.
  const sheetRange = links.parse(`${ORIGIN}/#/sheets/sheet-1?range=Sheet2!A1:B5`, "org-1");
  assert.deepEqual(sheetRange, {
    url: `${ORIGIN}/#/sheets/sheet-1?range=Sheet2!A1:B5`,
    module: "office",
    ref: { workspace: "org-1", type: "office.link", id: "sheet-1" },
    target: { range: "Sheet2!A1:B5" },
  });

  const fileRange = links.parse(`${ORIGIN}/#/file/sheet-1?range=A1:C3`, "org-1");
  assert.deepEqual(fileRange?.target, { range: "A1:C3" });
  assert.equal(fileRange?.ref.type, "office.link");

  const slideLink = links.parse(`${ORIGIN}/#/slides/deck-1?slide=3`, "org-1");
  assert.deepEqual(slideLink?.target, { slide: "3" });
  assert.equal(slideLink?.ref.id, "deck-1");

  const fileSlideLink = links.parse(`${ORIGIN}/#/file/deck-1?slide=s-2`, "org-1");
  assert.deepEqual(fileSlideLink?.target, { slide: "s-2" });

  const docHeading = links.parse(`${ORIGIN}/#/docs/doc-1?heading=Budget%20Summary`, "org-1");
  assert.deepEqual(docHeading?.target, { heading: "Budget Summary" });

  const fileHeading = links.parse(`${ORIGIN}/#/file/doc-1?heading=Overview`, "org-1");
  assert.deepEqual(fileHeading?.target, { heading: "Overview" });

  const plainSheet = links.parse(`${ORIGIN}/#/sheets/sheet-1`, "org-1");
  assert.equal(plainSheet?.ref.id, "sheet-1");
  assert.equal(plainSheet?.target, undefined);

  // Authorized reader receives full card with target preserved.
  const [adaCard] = await links.resolve(ctx("ada"), [sheetRange!]);
  assert.deepEqual(adaCard, {
    ref: { workspace: "org-1", type: "office.link", id: "sheet-1" },
    target: { range: "Sheet2!A1:B5" },
    url: `${ORIGIN}/#/sheets/sheet-1?range=Sheet2!A1:B5`,
    state: "ok",
    kind: "sheet",
    name: "Q1 Forecast",
    cover: { unit: "sheet", savedAt: 1700 },
    owner: { id: "ada", name: "Ada", isCaller: true },
    activity: { savedAt: 1700 },
    reader: { role: "manager", canShare: true, canManage: true },
    summarize: true,
  });

  // Restricted reader learns nothing private.
  const [bobCard] = await links.resolve(ctx("bob"), [sheetRange!]);
  assert.deepEqual(bobCard, {
    ref: { workspace: "org-1", type: "office.link", id: "sheet-1" },
    target: { range: "Sheet2!A1:B5" },
    url: `${ORIGIN}/#/sheets/sheet-1?range=Sheet2!A1:B5`,
    state: "restricted",
    canRequestAccess: true,
  });
  assert.equal(JSON.stringify(bobCard).includes("Q1 Forecast"), false);

  // Cross-organization link returns restricted without canRequestAccess.
  const [crossOrg] = await links.resolve(ctx("ada", "org-2"), [sheetRange!]);
  assert.deepEqual(crossOrg, {
    ref: { workspace: "org-1", type: "office.link", id: "sheet-1" },
    target: { range: "Sheet2!A1:B5" },
    url: `${ORIGIN}/#/sheets/sheet-1?range=Sheet2!A1:B5`,
    state: "restricted",
  });
});

test("Office resolver fails closed to restricted when Drive resolver is not registered", async () => {
  const links = createResourceLinks(ORIGIN);
  links.register(officeResourceLinkResolver({ resourceLinks: links }));
  const parsed = links.parse(`${ORIGIN}/#/docs/doc-9?heading=Intro`, "org-1")!;
  const [card] = await links.resolve(ctx("ada"), [parsed]);
  assert.deepEqual(card, {
    ref: { workspace: "org-1", type: "office.link", id: "doc-9" },
    target: { heading: "Intro" },
    url: `${ORIGIN}/#/docs/doc-9?heading=Intro`,
    state: "restricted",
  });
});
