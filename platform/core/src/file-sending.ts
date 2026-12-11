/*
 * Choosing, uploading and sending files from any app (OD3, decision 0093, points 5 to 7). Every app chooses Drive files
 * through one picker in the client core, uploads into the uploader's own Drive under `App/Place`, the folders made by
 * Drive through the documents port, and says before sending who cannot open what it sends through one dialog. Drive
 * records on each file the apps and places it was sent in. Chat, Mail and Copilot meet Drive in these types, and so
 * will every app of OD4, which is why they are the platform's and not one module's.
 *
 * It serves the `prepare` and `discuss` stages of a decision, where material is gathered and put in front of people;
 * where a file was sent serves `review`, the trace of what was shown to whom (decision 0084, section 5).
 */
import type { Role } from "./access.ts";
import type { EventDefinition } from "./event.ts";
import { FILE_RESOURCE_TYPE, type Kind } from "./files.ts";

/** An app as an upload folder and a record of sending name it: its module's id, as `chat` or `mail`. */
export const SENDING_APP = /^[a-z][a-z0-9-]{0,39}$/;
/**
 * A place in an app as an upload folder and a record of sending name it: the app's own id of a conversation, a
 * mailbox, a meeting. It is one key of the app's, never shown as it is: the place's name is. A mailbox is named by its
 * address, which may hold an apostrophe, a slash or letters of any script, so only spaces and control characters are
 * kept out; 320 characters hold the longest address (RFC 3696).
 */
export const SENDING_PLACE = /^[^\s\u0000-\u001f\u007f]{1,320}$/u;
/** The longest name a place is given, which is also the longest a folder's name is cut to. */
export const SENDING_PLACE_NAME_MAX = 200;

/**
 * Where uploads from an app go in the uploader's Drive: a folder named for the app at the top of their files, and one
 * in it for the place, as Chat's `Chat/<conversation>` (decision 0026). The names are what the folders are called when
 * they are made; a person may rename or move them afterwards, and they are found by the app and the place, not by name.
 */
export interface UploadPlace {
  /** The app, as `SENDING_APP`. */
  app: string;
  /** The place in the app, as `SENDING_PLACE`. */
  place: string;
  /** The name of the app's folder, as the app calls itself: `Chat`. */
  appName: string;
  /** The name of the place's folder: a space's name, the people of a conversation, a mailbox's address. */
  placeName: string;
}

/** The folder an upload from an app's place goes to, in the uploader's own Drive. */
export interface UploadFolder {
  app: string;
  place: string;
  /** The place's folder, where the uploads go. */
  folder: string;
}

/** What an app says of where it sent files, when it sends them. */
export interface SentPlace {
  /** The app, as `SENDING_APP`. */
  app: string;
  /** The place in the app, as `SENDING_PLACE`. */
  place: string;
  /**
   * The type of resource the place is to the authorization service, as `chat.conversation`, with `place` its id. Who
   * reads the record besides its sender is whoever may read that resource (`FileSentRecord`).
   */
  resource: string;
  /** The place's name as the app calls it now, kept with the record: the place may be renamed or gone later. */
  name?: string;
}

/**
 * Where a file was sent (decision 0093, point 7): one app's place, by one person, with when they first and last sent it
 * there and how often. Drive appends it when an app sends the file; nothing removes it but the removal of the file.
 *
 * Reading the file is not enough to read the record: the place may be a private conversation or someone's mailbox. Its
 * sender reads it, and whoever may read the place; anyone else is not told that there is one.
 */
export interface FileSentRecord {
  app: string;
  place: string;
  /** The type of resource the place is, as `chat.conversation`. */
  resource: string;
  /** The place's name as the app called it the last time the file was sent there. */
  name?: string;
  /** Who sent it. */
  by: { id: string; name?: string };
  /** When it was first sent there, in milliseconds since 1970. */
  firstAt: number;
  /** When it was last sent there, in milliseconds since 1970. */
  lastAt: number;
  /** How many times this person sent it there. */
  times: number;
}

export const fileSentRecordSchema = {
  type: "object",
  description: "One app's place a file was sent in, by one person.",
  additionalProperties: false,
  required: ["app", "place", "resource", "by", "firstAt", "lastAt", "times"],
  properties: {
    app: { type: "string", pattern: SENDING_APP.source, description: "The app the file was sent in, by its module's id.", examples: ["chat"] },
    place: { type: "string", description: "The app's own id of the place: a conversation, a mailbox, an assistant's conversation." },
    resource: { type: "string", description: "The type of resource the place is, with the place its id.", examples: ["chat.conversation"] },
    name: { type: "string", description: "The place's name as the app called it the last time the file was sent there." },
    by: {
      type: "object", required: ["id"], additionalProperties: false, description: "Who sent it.",
      properties: { id: { type: "string", description: "The person's id." }, name: { type: "string", description: "Their name, when the directory knows it." } },
    },
    firstAt: { type: "number", description: "When it was first sent there, in milliseconds since 1970." },
    lastAt: { type: "number", description: "When it was last sent there, in milliseconds since 1970." },
    times: { type: "integer", minimum: 1, description: "How many times this person sent it there." },
  },
} as const;

/** The capabilities of this contract, by id. */
export const fileSendingOperations = {
  /** Where a file was sent, for whoever may read it: their own sendings, and those in places they may read too. */
  sentList: "drive.file.sent.list",
  /** Who among people and groups cannot open each of some files, and which roles the caller may give them. */
  accessCheck: "drive.file.access.check",
} as const;

/**
 * A file was sent in an app's place: told once per sending, with the place, never with the file's content, and only to
 * the person who sent it, since others who may read the file need not know the place.
 */
export const fileSentEvent = {
  type: "files.file.sent", version: 1, resource: FILE_RESOURCE_TYPE, audience: "actor", flowSubjectRead: true,
  description: "You sent a file in a place of an app, such as a Chat conversation or a mail, and Drive recorded it on the file. It names the file, the app and the place, not the file's content, and is told to the person who sent it alone.",
  data: {
    type: "object", required: ["id", "kind", "app", "place"],
    properties: {
      id: { type: "string", description: "The file." },
      kind: { type: "string", description: "The file's kind." },
      app: { type: "string", description: "The app it was sent in." },
      place: { type: "string", description: "The app's own id of the place it was sent in." },
    },
  },
} as const satisfies EventDefinition;

/**
 * Someone or something a file is shown to: a person, a group, or a set of people a module keeps and names
 * `<module>.<type>`, as a Chat conversation (decision 0026). Mail also names people by an address it could not match.
 */
export interface FileRecipient {
  kind: "user" | "group" | "address" | `${string}.${string}`;
  id: string;
  /** How the dialog names them. */
  name?: string;
}

/** A recipient who cannot open a file, or for whom it cannot be told, and whether sharing from here can let them in. */
export type FileRecipientWithout = FileRecipient & {
  /** False for whom the caller cannot give a role from here: an address outside, one the workspace does not know, or one the file's Drive or label keeps out. */
  shareable?: boolean;
  /** True when it cannot be told whether they open it: the sender is told that, not that they cannot. */
  unknown?: boolean;
};

/** The roles a sender may give from the dialog: never the manager's, as Chat never gave it (CHAT-041). */
export const SENDING_ROLES = ["viewer", "commenter", "editor"] as const satisfies readonly Role[];
export type SendingRole = typeof SENDING_ROLES[number];

/** One file, as the check found it. */
export interface FileAccessEntry {
  file: { id: string; name?: string; kind?: Kind };
  /** Who among the recipients cannot open it, or may not be able to: those marked `unknown`. */
  cannotOpen: FileRecipientWithout[];
  /** Whether the caller may share it at all. */
  canShare: boolean;
  /** The roles the caller may give on it from the dialog: none above their own. Left out, any of `SENDING_ROLES`. */
  grantable?: SendingRole[];
}

/** Who cannot open which of some files, before they are sent. */
export interface FileAccessCheck {
  files: FileAccessEntry[];
  /** Whether people from outside the organization are among the recipients, for a warning. */
  external?: boolean;
}

const recipientSchema = {
  type: "object", required: ["kind", "id"], additionalProperties: false,
  properties: {
    kind: { type: "string", enum: ["user", "group"], description: "user or group." },
    id: { type: "string", description: "The person's or the group's id." },
    name: { type: "string", description: "Their name, when the directory knows it." },
    shareable: { type: "boolean", description: "Whether the caller can give them a role on the file from here." },
    unknown: { type: "boolean", description: "True when it cannot be told whether they open it: a group, where the caller may not see who has access to the file." },
  },
} as const;

export const fileAccessCheckSchema = {
  type: "object", required: ["files"], additionalProperties: false,
  properties: {
    files: {
      type: "array",
      items: {
        type: "object", required: ["file", "cannotOpen", "canShare"], additionalProperties: false,
        properties: {
          file: {
            type: "object", required: ["id"], additionalProperties: false, description: "The file; its name and kind only for a caller who may read it.",
            properties: { id: { type: "string", description: "The file's id." }, name: { type: "string", description: "Its name." }, kind: { type: "string", description: "Its kind." } },
          },
          cannotOpen: { type: "array", items: recipientSchema, description: "Who among the recipients cannot open it, or may not be able to where unknown is true. Everyone left out can open it. A group is listed unless the file is shared with it or with everyone in the organization, so one that does not exist is listed as well." },
          canShare: { type: "boolean", description: "Whether the caller may share it." },
          grantable: { type: "array", items: { type: "string", enum: [...SENDING_ROLES] }, description: "The roles the caller may give on it: none above their own, never manager." },
        },
      },
    },
    external: { type: "boolean", description: "Whether a guest of the organization is among the recipients." },
  },
} as const;

/** The roles of `SENDING_ROLES` no higher than one's own, which is what one may give. */
export function grantableBy(role: Role | undefined): SendingRole[] {
  if (!role) return [];
  const rank = (value: Role) => ["viewer", "commenter", "editor", "manager"].indexOf(value);
  return SENDING_ROLES.filter((each) => rank(each) <= rank(role));
}

/**
 * What the picker offers and takes (decision 0093, point 5). Each app opens the same picker with the options its place
 * needs; the page's component adds how to upload (client-core `files/FilePicker`).
 */
export interface FilePickerOptions {
  /** The kinds offered, as `doc` or `upload`; left out, every kind. Folders are offered only with `folders`. */
  kinds?: Kind[];
  /** MIME types accepted from Drive or the device, including families such as image/*. */
  mediaTypes?: readonly string[];
  /** Whether more than one may be chosen. One by default, as Google's picker. */
  multiple?: boolean;
  /** Whether folders may be chosen too, for what names a whole folder. */
  folders?: boolean;
  /**
   * Whether a file under a protected place (EN2, decision 0044) may be chosen. Left out, such a file is shown with the
   * reason and cannot be chosen, since its content opens only in an approved browser.
   */
  protectedFiles?: boolean;
  /** The most that may be chosen at once, counting `already`; left out, no limit. */
  limit?: number;
  /** Ids already chosen in the app: shown as chosen, not chosen again, and counted in `limit`. */
  already?: readonly string[];
}

/** What the picker answers: the files chosen, those uploaded among them first. */
export interface FilePickerResult<File = { id: string; name: string; kind: Kind }> {
  files: File[];
  /** The ids of the files uploaded from the device during this choice. */
  uploaded: string[];
}
