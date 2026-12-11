import type { EventDefinition } from "@open-workspace/core/event";

/*
 * What the image editor tells the rest of the workspace (AGF-003). Setting a frame is a save of the file, which Drive
 * tells as files.file.saved; making an image file and its export are files Drive tells as files.file.created. Two of
 * these say what the new file was made from, and one that a model changed an image file (P1.4). None carries anything
 * of the picture, or of what a model was asked.
 */
const string = { type: "string" };
const imageEvent = (type: string, description: string, properties: Record<string, unknown>, required = Object.keys(properties)): EventDefinition => ({
  type, version: 1, description, resource: "drive.file", data: { type: "object", required, properties },
});

export const mediaEvents = {
  created: imageEvent("media.image.created",
    "An image file was made from a picture by a program or for a person. `source` is the upload it was made from, left out when the program sent the picture's bytes.",
    { id: string, source: string }, ["id"]),
  exported: imageEvent("media.image.exported",
    "The result of an image file was written out as a picture kept in Drive. `file` is the new file's id, `format` its format.",
    { id: string, format: string, file: string }),
  edited: imageEvent("media.image.edited",
    "A model changed an image file, as someone asked it to. `change` is what was asked for: `background` when the background was removed, `prompt` when someone described the change, `text` when text in the picture was. `part` says whether only a part of the picture was changed.",
    { id: string, change: string, part: { type: "boolean" } }),
};
