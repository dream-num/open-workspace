import type { FUniver } from "@univerjs/core/facade";
import { createBoardStickyElement, getBoardsEmptySnapshot, type IBoardData } from "@univerjs-pro/boards";
import { boardTextBody, withCurrentNames } from "../mentions.ts";
import { ToolInputError } from "./define.ts";

/*
 * What a program does with a whiteboard, through the Facade of Univer's Boards: read what is on it, add sticky notes,
 * shapes, text and connectors between them, and change or remove what is there, as a person does with the board's
 * toolbar. The Facade's own description of each element (its type, its kind of shape, its visible text, its bounds)
 * is what a program reads.
 */

export type Board = ReturnType<FUniver["createBoard"]>;

export class BoardError extends ToolInputError {}

/** The shapes a program draws, by the names of the SDK's shape presets: the common ones of a board's shape menu. */
export const shapes = [
  "rect", "roundRect", "ellipse", "diamond", "triangle", "parallelogram", "trapezoid", "hexagon", "octagon", "star5", "cloud", "heart",
  "rightArrow", "leftArrow", "upArrow", "downArrow", "can", "cube", "flowChartProcess", "flowChartDecision", "flowChartTerminator",
] as const;
/** The colors of the board's sticky notes, as its own toolbar offers them. */
export const stickyColors = {
  purple: "rgba(158, 109, 227, 0.3)", red: "rgba(254, 75, 75, 0.3)", orange: "rgba(255, 140, 81, 0.3)", green: "rgba(164, 220, 22, 0.3)",
  blue: "rgba(45, 174, 255, 0.3)", indigo: "rgba(58, 96, 247, 0.3)", pink: "rgba(242, 72, 166, 0.3)", gray: "rgba(153, 153, 153, 0.3)",
} as const;
const STICKY = { width: 180, height: 132 };
const SHAPE = { width: 160, height: 100 };
const TEXT = { width: 200, height: 64 };
/** The room left between something new and what is on the board already, as the Facade leaves it. */
const GAP = 80;
/** The most a call adds at once. */
const MOST = 200;

export function openBoard(api: FUniver, id: string, name: string, snapshot: unknown): Board {
  const data = (snapshot as IBoardData | undefined) ?? getBoardsEmptySnapshot(id, name);
  return api.createBoard({ ...data, id, name });
}

export interface BoardElementView {
  id: string; type: string; subtype?: string; text?: string;
  left: number; top: number; width: number; height: number;
  /** For a connector: the elements it joins. */
  from?: string; to?: string;
}
export interface BoardView { name: string; elements: BoardElementView[] }

/** Everything on the board, from back to front, as the Facade describes it. */
export function readBoard(board: Board, names?: ReadonlyMap<string, string>): BoardView {
  return {
    name: board.getName(),
    elements: board.describeElements().map((element) => {
      const { left = 0, top = 0, width = 0, height = 0 } = element.bounds ?? element.transform ?? {};
      const joined = element as { startElementId?: string; endElementId?: string };
      const named = names?.size && element.text?.includes("@") ? withCurrentNames(boardTextBody(board.getElement(element.id)), names) : undefined;
      const text = (named?.dataStream.replace(/\r\n$/, "").replace(/\r/g, "\n") ?? element.text)?.replace(/[\u001e\u001f]/g, "");
      return {
        id: element.id, type: element.type, ...(element.subtype ? { subtype: element.subtype } : {}), ...(text ? { text } : {}),
        left, top, width, height,
        ...(joined.startElementId ? { from: joined.startElementId } : {}), ...(joined.endElementId ? { to: joined.endElementId } : {}),
      };
    }),
  };
}

export interface NewItem {
  type: "sticky" | "shape" | "text" | "connector";
  /** A name the call's other items use for it, in `from` and `to`. */
  key?: string;
  text?: string;
  shape?: (typeof shapes)[number];
  color?: string;
  left?: number; top?: number; width?: number; height?: number;
  from?: string; to?: string;
}

const finite = (value: unknown) => value === undefined || (typeof value === "number" && Number.isFinite(value));

/**
 * Adds items to the board in order. One without a position goes to the right of what is there, as a person's next
 * note would. A connector joins two elements by their ids, or by the keys of items added before it in the same call.
 * Answers with the board afterwards and the ids the items got.
 */
export function addToBoard(board: Board, items: NewItem[]) {
  if (!Array.isArray(items) || !items.length) throw new BoardError("items must list at least one thing to add.");
  if (items.length > MOST) throw new BoardError(`At most ${MOST} items are added at once.`);
  const keys = new Map<string, string>();
  const added: string[] = [];
  const idOf = (given: string | undefined, which: string, index: number) => {
    const id = given === undefined ? undefined : keys.get(given) ?? given;
    if (!id || !board.getElement(id)) throw new BoardError(`Item ${index + 1}: ${which} names no element on the board. Give an id office.board.read lists, or the key of an item added before it.`);
    return id;
  };
  items.forEach((item, index) => {
    if (!item || typeof item !== "object") throw new BoardError(`Item ${index + 1} is not an object.`);
    if (![item.left, item.top, item.width, item.height].every(finite)) throw new BoardError(`Item ${index + 1}: left, top, width and height are numbers.`);
    if (item.key !== undefined && keys.has(item.key)) throw new BoardError(`Item ${index + 1}: the key ${item.key} is used twice.`);
    const size = item.type === "sticky" ? STICKY : item.type === "text" ? TEXT : SHAPE;
    const width = item.width ?? size.width;
    const height = item.height ?? size.height;
    const place = () => {
      if (item.left !== undefined && item.top !== undefined) return { left: item.left, top: item.top };
      const free = board.getNextAvailableBounds({ width, height, gap: GAP });
      return { left: item.left ?? free?.left ?? 0, top: item.top ?? free?.top ?? 0 };
    };
    let id: string | undefined;
    switch (item.type) {
      case "sticky": {
        const color = item.color ?? "blue";
        const fill = (stickyColors as Record<string, string>)[color];
        if (!fill) throw new BoardError(`Item ${index + 1}: a sticky note is ${Object.keys(stickyColors).join(", ")}.`);
        const element = createBoardStickyElement({ ...place(), width, height, fillColor: fill });
        if (!board.addElement(element)) throw new BoardError(`Item ${index + 1} could not be added.`);
        if (item.text) board.getShape(element.id)?.getText().setText(item.text);
        id = element.id;
        break;
      }
      case "shape": {
        const shape = item.shape ?? "roundRect";
        if (!(shapes as readonly string[]).includes(shape)) throw new BoardError(`Item ${index + 1}: the shapes are ${shapes.join(", ")}.`);
        const { left, top } = place();
        id = board.insertShapeAtPoint({ point: { x: left, y: top }, shapeType: shape, width, height, ...(item.text ? { text: item.text } : {}), ...(item.color ? { fillColor: item.color } : {}) })?.id;
        break;
      }
      case "text": {
        if (!item.text) throw new BoardError(`Item ${index + 1}: text needs its text.`);
        id = board.insertText({ ...place(), width, height, text: item.text })?.id;
        break;
      }
      case "connector": {
        const from = idOf(item.from, "from", index);
        const to = idOf(item.to, "to", index);
        id = board.insertConnector({ fromElementId: from, toElementId: to })?.id;
        if (id && item.text) board.setConnectorLabelText(id, item.text);
        break;
      }
      default: throw new BoardError(`Item ${index + 1}: the types are sticky, shape, text and connector.`);
    }
    if (!id) throw new BoardError(`Item ${index + 1} could not be added.`);
    if (item.key !== undefined) keys.set(item.key, id);
    added.push(id);
  });
  return { ...readBoard(board), added };
}

export const boardChanges = ["set_text", "move", "resize", "set_color", "delete"] as const;
export type BoardChange = (typeof boardChanges)[number];

/** Changes one element of the board: its text, its place, its size or its color, or removes it. */
export function changeBoard(board: Board, change: BoardChange, given: { element?: string; text?: string; left?: number; top?: number; width?: number; height?: number; color?: string }) {
  const element = given.element ? board.getElement(given.element) : null;
  if (!element) throw new BoardError("Name the element in `element`, by an id office.board.read lists.");
  if (![given.left, given.top, given.width, given.height].every(finite)) throw new BoardError("left, top, width and height are numbers.");
  const id = element.id;
  switch (change) {
    case "set_text": {
      if (typeof given.text !== "string") throw new BoardError("Give the text in `text`.");
      if (element.type === "text") board.setTextContent(id, given.text);
      else if (element.type === "connector") board.setConnectorLabelText(id, given.text);
      else {
        const shape = board.getShape(id);
        if (!shape) throw new BoardError(`A ${element.type} holds no text a program can set here.`);
        shape.getText().setText(given.text);
      }
      break;
    }
    case "move":
      if (given.left === undefined && given.top === undefined) throw new BoardError("Give the new place in `left` and `top`.");
      board.setElementTransform(id, { ...(given.left !== undefined ? { left: given.left } : {}), ...(given.top !== undefined ? { top: given.top } : {}) });
      break;
    case "resize":
      if (given.width === undefined && given.height === undefined) throw new BoardError("Give the new size in `width` and `height`.");
      if ((given.width ?? 1) <= 0 || (given.height ?? 1) <= 0) throw new BoardError("A size is more than 0.");
      board.setElementTransform(id, { ...(given.width !== undefined ? { width: given.width } : {}), ...(given.height !== undefined ? { height: given.height } : {}) });
      break;
    case "set_color": {
      const shape = board.getShape(id);
      if (!shape || !given.color) throw new BoardError(shape ? "Give the color in `color`, such as #fbbc04 or a sticky note's blue." : `A ${element.type} has no fill to color.`);
      shape.setSolidFill((stickyColors as Record<string, string>)[given.color] ?? given.color);
      break;
    }
    case "delete": board.removeElement(id); break;
    default: throw new BoardError(`${String(change)} is not a change. The changes are ${boardChanges.join(", ")}.`);
  }
  return readBoard(board);
}

/** The few lines a file list shows of a board: the text on it. */
export const previewOf = (board: Board) => readBoard(board).elements.flatMap((element) => element.text ? [element.text.replace(/\s+/g, " ").slice(0, 60)] : []).slice(0, 6).join("\n");
