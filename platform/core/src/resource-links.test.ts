import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractResourceLinks,
  matchResourceLink,
  sanitizeResolvedCard,
  type ResolvedCard,
  type ResourceLinkDeclaration,
} from "./resource-links.ts";

const declarations: ResourceLinkDeclaration[] = [
  {
    module: "drive",
    patterns: ["/d/:file", "#/file/:file", "#/drive/folder/:folder"],
    types: ["drive.file", "drive.folder"],
    patternTypes: {
      "/d/:file": "drive.file",
      "#/file/:file": "drive.file",
      "#/drive/folder/:folder": "drive.folder",
    },
  },
  {
    module: "office",
    patterns: [
      "#/sheets/:file?range=:range",
      "#/sheets/:file",
      "#/slides/:file?slide=:slide",
      "#/docs/:file?heading=:heading",
    ],
    types: ["drive.file"],
  },
  {
    module: "chat",
    patterns: ["#/chat/:conversation/m/:message", "#/chat/:conversation/t/:thread/m/:message"],
    types: ["chat.message"],
    idParam: "message",
  },
];

test("matchResourceLink recognizes deployment links, share links, and target parameters", () => {
  const origin = "https://workspace.example.com";

  const sheetRange = matchResourceLink(
    "https://workspace.example.com/#/sheets/sheet-42?range=Sheet2!A1:B10",
    origin,
    declarations,
    "org-1",
  );
  assert.deepEqual(sheetRange, {
    url: "https://workspace.example.com/#/sheets/sheet-42?range=Sheet2!A1:B10",
    module: "office",
    ref: { workspace: "org-1", type: "drive.file", id: "sheet-42" },
    target: { range: "Sheet2!A1:B10" },
  });

  const shareLink = matchResourceLink("https://workspace.example.com/d/doc-9", origin, declarations, "org-1");
  assert.deepEqual(shareLink, {
    url: "https://workspace.example.com/d/doc-9",
    module: "drive",
    ref: { workspace: "org-1", type: "drive.file", id: "doc-9" },
  });

  const folder = matchResourceLink("https://workspace.example.com/#/drive/folder/fld-3", origin, declarations, "org-1");
  assert.deepEqual(folder, {
    url: "https://workspace.example.com/#/drive/folder/fld-3",
    module: "drive",
    ref: { workspace: "org-1", type: "drive.folder", id: "fld-3" },
  });

  const msg = matchResourceLink("https://workspace.example.com/#/chat/conv-1/t/root-5/m/msg-9", origin, declarations, "org-1");
  assert.deepEqual(msg, {
    url: "https://workspace.example.com/#/chat/conv-1/t/root-5/m/msg-9",
    module: "chat",
    ref: { workspace: "org-1", type: "chat.message", id: "msg-9" },
    target: { thread: "root-5", params: { conversation: "conv-1" } },
  });
});

test("matchResourceLink rejects links from another deployment or unsafe schemes", () => {
  const origin = "https://workspace.example.com";
  assert.equal(matchResourceLink("https://other.example.com/d/doc-9", origin, declarations), undefined);
  assert.equal(matchResourceLink("http://workspace.example.com/d/doc-9", origin, declarations), undefined);
  assert.equal(matchResourceLink("https://user:pass@workspace.example.com/d/doc-9", origin, declarations), undefined);
  assert.equal(matchResourceLink("javascript:alert(1)", origin, declarations), undefined);
});

test("extractResourceLinks handles plain text, markdown links, deduplication, and the 5-card limit", () => {
  const origin = "https://workspace.example.com";
  const text = [
    "Review [Q4 Budget](https://workspace.example.com/#/sheets/f1?range=A1:C5),",
    "and https://workspace.example.com/d/f2.",
    "Repeat https://workspace.example.com/d/f2",
    "https://outside.example.org/news",
    "https://workspace.example.com/d/f3",
    "https://workspace.example.com/d/f4",
    "https://workspace.example.com/d/f5",
    "https://workspace.example.com/d/f6",
  ].join(" ");
  const links = extractResourceLinks(text, origin, declarations, { workspace: "org-1" });
  assert.equal(links.length, 5);
  assert.deepEqual(links.map((l) => l.ref.id), ["f1", "f2", "f3", "f4", "f5"]);
  assert.deepEqual(links[0]!.target, { range: "A1:C5" });
});

test("sanitizeResolvedCard strips all private metadata from restricted cards", () => {
  const leaky = {
    ref: { workspace: "org-1", type: "drive.file", id: "secret-1" },
    state: "restricted",
    canRequestAccess: true,
    name: "Top Secret M&A Plan",
    owner: { id: "u1", name: "Ada", isCaller: false },
  } as unknown as ResolvedCard;
  assert.deepEqual(sanitizeResolvedCard(leaky), {
    ref: { workspace: "org-1", type: "drive.file", id: "secret-1" },
    state: "restricted",
    canRequestAccess: true,
  });
});
