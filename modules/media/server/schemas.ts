import { filePartOperations } from "@open-workspace/core/file-parts";

/* What programs give and are given of an image file, in the words every capability of the module shares. */

export const frameSchema = {
  type: "object", required: ["cx", "cy", "width", "height"], additionalProperties: false,
  description: "The part of the turned picture that is shown, in source pixels. Its sides are parallel to the result's, and no corner may lie beyond the picture.",
  properties: {
    cx: { type: "number", description: "The centre's distance from the left edge of the turned picture." },
    cy: { type: "number", description: "The centre's distance from the top edge of the turned picture." },
    width: { type: "number", minimum: 1, description: "The result's width in source pixels." },
    height: { type: "number", minimum: 1, description: "The result's height in source pixels." },
  },
} as const;
const size = (what: string) => ({
  type: "object", required: ["width", "height"], description: what,
  properties: { width: { type: "integer", description: "Pixels across." }, height: { type: "integer", description: "Pixels down." } },
}) as const;
export const stateSchema = {
  type: "object", required: ["id", "name", "revision", "source", "transform", "output"],
  properties: {
    id: { type: "string", description: "The image file's id in Drive." },
    name: { type: "string", description: "The file's name." },
    revision: { type: "integer", description: "The revision of the file's content this state was read at. Give it back as `base` to change only what you read." },
    source: {
      type: "object", required: ["type", "width", "height"],
      description: `The picture the result is drawn from, upright: as it arrived, or as a model last made it, and then original names the one that arrived. Its bytes are not sent: they are a part of the file, named by part and read at url or with ${filePartOperations.get}. A file whose picture is still kept inside its content has neither until its next change.`,
      properties: {
        type: { type: "string", description: "Its media type, such as image/png." },
        width: { type: "integer", description: "Pixels across." }, height: { type: "integer", description: "Pixels down." },
        part: { type: "string", description: `The name of the part of the file that holds the picture's bytes, the SHA-256 of the bytes: give it as name to ${filePartOperations.get} with the file's id.` },
        url: { type: "string", description: "The address of the picture's bytes on the workspace server: GET it whole or with Range. Whoever may read the file reads it, except in a shared drive, where reading a file's parts also needs the right to take a copy (download), as drive.file.read does; without it the address answers 403 though this state names it." },
      },
    },
    transform: {
      type: "object", required: ["turns", "angle", "frame"], description: "How the result is drawn from the source: quarter turns, then the angle, then the frame.",
      properties: {
        turns: { type: "integer", description: "Quarter turns counterclockwise, 0 to 3." },
        angle: { type: "number", description: "Degrees clockwise around the frame's centre, -90 to 90." },
        frame: frameSchema,
      },
    },
    output: size("The result's size in pixels."),
    original: {
      type: "object", required: ["type", "width", "height", "part", "url"],
      description: "The picture as it arrived, when a model has changed the file since: source is then what the model made. media.image.reset returns to it. Absent otherwise.",
      properties: {
        type: { type: "string", description: "Its media type." }, width: { type: "integer", description: "Pixels across." }, height: { type: "integer", description: "Pixels down." },
        part: { type: "string", description: "The name of the part of the file that holds its bytes." }, url: { type: "string", description: "The address of its bytes on the workspace server." },
      },
    },
  },
} as const;

export const areaSchema = {
  type: "object", required: ["x", "y", "width", "height"], additionalProperties: false,
  description: "The part of the result to change, in the result's own pixels (output of media.image.get), from its top left. Every pixel outside it stays as it was. Left out: the whole picture, which then comes at the size the model draws.",
  properties: {
    x: { type: "number", minimum: 0, description: "Its left edge." }, y: { type: "number", minimum: 0, description: "Its top edge." },
    width: { type: "number", exclusiveMinimum: 0, description: "Its width, at least 16." }, height: { type: "number", exclusiveMinimum: 0, description: "Its height, at least 16." },
  },
} as const;

export const shared = { version: 1, module: "media", openWorld: false, channels: ["http", "mcp", "cli", "automation"] } as const;
export const idInput = { type: "string", minLength: 1, description: "The image file's id, from drive.file.list or drive.file.search, where its kind is image." } as const;
