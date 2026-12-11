import type { EventDefinition } from "@open-workspace/core/event";

/*
 * What the image editor tells the rest of the workspace (AGF-003). Setting a frame is a save of the file, which Drive
 * tells as files.file.saved; making an image file and its export are files Drive tells as files.file.created. These
 * two say what the new file was made from. Neither carries anything of the picture.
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
};
