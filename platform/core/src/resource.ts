/*
 * A reference to something a capability works on: a file, a folder, later a message or an event. It says
 * which workspace it is in, what type of thing it is and its stable id. A thing that lives in another system,
 * such as a file in Nextcloud, also names the connection and its id there. Holding a reference grants nothing.
 */
export interface ResourceRef {
  workspace: string;
  /** `<module>.<type>`, such as `drive.file`. */
  type: string;
  id: string;
  source?: { connection: string; id: string };
}
