import type { ExecutionContext } from "@open-workspace/core/context";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { mentionsOf } from "../mentions.ts";
import { addToBoard, boardChanges, changeBoard, openBoard, previewOf, readBoard, shapes, stickyColors, type Board, type BoardChange, type NewItem } from "./boards.ts";
import { capability, command, id, kinds, query } from "./define.ts";
import type { ToolKit } from "./kit.ts";
import type { UnitKind } from "./session.ts";

/* The tools for whiteboards (T1): what a person does with a board's sticky notes, shapes, text and connectors. */

const boards: UnitKind<Board> = {
  type: kinds.board,
  open: (api, file, snapshot) => openBoard(api, file.id, file.name, snapshot),
  save: (board) => board.save(),
  preview: previewOf,
};

const place = { type: "number", description: "In board units, from the board's origin." };
const boardView = {
  type: "object", required: ["name", "elements"],
  properties: {
    name: { type: "string" },
    elements: {
      type: "array", description: "What is on the board, from back to front.",
      items: {
        type: "object", required: ["id", "type", "left", "top", "width", "height"],
        properties: {
          id: { type: "string" }, type: { type: "string", description: "shape, text, connector, container, image, table and the others." },
          subtype: { type: "string", description: "For a shape, its kind: foldedCorner for a sticky note, roundRect, ellipse and the others." },
          text: { type: "string" }, left: place, top: place, width: place, height: place,
          from: { type: "string", description: "For a connector: the element it starts at." }, to: { type: "string", description: "For a connector: the element it ends at." },
        },
      },
    },
  },
};

export function boardTools(kit: ToolKit, currentNames: (context: ExecutionContext, people: string[]) => Promise<ReadonlyMap<string, string>>): Capability[] {
  return [
    capability<{ id: string }>({
      ...query, id: "office.board.read",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Reads a whiteboard: everything on it from back to front, each with its id, its type (a shape, text, a connector, a container), its kind of shape (foldedCorner is a sticky note), its text, its place and size, and for a connector the elements it joins.",
      input: { type: "object", required: ["id"], properties: { id } },
      output: boardView,
    }, async ({ id: given }, context) => {
      const file = await kit.fileOf(context, given, "board");
      return kit.read(context, file, boards, async (_api, board) => {
        const people = mentionsOf("board", file.id, board.save()).map((mention) => mention.person);
        return readBoard(board, people.length ? await currentNames(context, people) : undefined);
      });
    }),
    capability<{ id: string; items: NewItem[] }>({
      ...command, id: "office.board.add", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: `Adds to a whiteboard, in order: sticky notes (${Object.keys(stickyColors).join(", ")}), shapes (${shapes.slice(0, 6).join(", ")} and more), text, and connectors that join two elements. An item without a place goes to the right of what is there. A connector names the elements it joins by id, or by the key of an item added before it in the same call. Answers with the board afterwards and the ids of the items added.`,
      input: {
        type: "object", required: ["id", "items"],
        properties: {
          id,
          items: {
            type: "array", minItems: 1, maxItems: 200,
            items: {
              type: "object", required: ["type"], additionalProperties: false,
              properties: {
                type: { type: "string", enum: ["sticky", "shape", "text", "connector"] },
                key: { type: "string", description: "A name later items of this call use for it in from and to." },
                text: { type: "string" },
                shape: { type: "string", enum: [...shapes], description: "For a shape. Left out, roundRect." },
                color: { type: "string", description: "For a sticky note, one of its colors (blue unless given); for a shape, a fill such as #fbbc04." },
                left: place, top: place, width: place, height: place,
                from: { type: "string", description: "For a connector: an element's id or an earlier item's key." },
                to: { type: "string", description: "For a connector: an element's id or an earlier item's key." },
              },
            },
          },
        },
      },
      output: { ...boardView, required: [...boardView.required, "added"], properties: { ...boardView.properties, added: { type: "array", items: { type: "string" }, description: "The ids of the items added, in order." } } },
    }, async ({ id: given, items }, context) => {
      const file = await kit.fileOf(context, given, "board");
      return kit.change(context, "office.board.add", file, boards, (_api, board) => addToBoard(board, items));
    }),
    capability<{ id: string; change: BoardChange; element: string; text?: string; left?: number; top?: number; width?: number; height?: number; color?: string }>({
      ...command, id: "office.board.change", idempotent: false,
      acts: [{ act: "edit", resource: "drive.file", target: "id" }],
      description: "Changes one element of a whiteboard: set_text puts text in a sticky note, shape, text or a connector's label; move puts it at left and top; resize gives it a width and height; set_color fills a shape or sticky note; delete removes it. Answers with the board afterwards.",
      input: {
        type: "object", required: ["id", "change", "element"],
        properties: {
          id, change: { type: "string", enum: [...boardChanges] }, element: { type: "string", description: "The element's id, as office.board.read lists it." },
          text: { type: "string" }, left: place, top: place, width: place, height: place,
          color: { type: "string", description: "For set_color: a sticky note's color name or a color such as #fbbc04." },
        },
      },
      output: boardView,
    }, async ({ id: given, change, element, ...rest }, context) => {
      const file = await kit.fileOf(context, given, "board");
      return kit.change(context, "office.board.change", file, boards, (_api, board) => changeBoard(board, change, { element, ...rest }));
    }),
  ];
}
