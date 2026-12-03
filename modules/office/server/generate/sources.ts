import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceFile } from "@open-workspace/core/files";

/*
 * The source files of a generation (BP19; GEN-012). A person names files; each is read as the caller, so a file they
 * may not read never reaches a model, and what is read is the text a person sees in its editor. Access is asked
 * again when the model call's turn comes (`authorize`), since it may have waited on its connection's queue.
 */

/** How many source files one request names. Chosen: neither Google nor Microsoft publishes a number (DESIGN, Open). */
export const MAX_SOURCES = 5;
/** How much of one source is read, in characters: what Copilot reads of one tool's answer (modules/copilot/server/runs.ts). */
export const SOURCE_TEXT = 16_000;
/** The kinds of file read as a source. */
export const sourceKinds = ["doc", "smartdoc", "slide"] as const;

export interface SourceText { id: string; name: string; kind: string; text: string }
export interface Sources {
  list: SourceText[];
  /** What to tell the person beside the result: a source that was read in part. */
  notices: string[];
  /** Asks again that every source is still the caller's to read. Throws the refusal when one is not. */
  authorize(): Promise<void>;
}

export interface SourceReader {
  /** The file, if the caller may read it. `undefined` for a file that is not there or not theirs to see. */
  find(context: ExecutionContext, id: string): Promise<WorkspaceFile | undefined>;
  /** The text of a file of one of `sourceKinds`, as its editor shows it. */
  text(context: ExecutionContext, file: WorkspaceFile): Promise<string>;
}

/** A file that is missing and one the caller may not read are refused alike, by the id that was given: a name would tell that it exists. */
const refused = (id: string) => new WorkspaceError("forbidden", `The source ${id} cannot be read: there is no file with that id, or you may not read it. Nothing was sent to a model.`);

export async function readSources(reader: SourceReader, context: ExecutionContext, ids: readonly string[] = []): Promise<Sources> {
  if (new Set(ids).size !== ids.length) throw new WorkspaceError("invalid_input", "Name each source once.");
  if (ids.length > MAX_SOURCES) throw new WorkspaceError("invalid_input", `At most ${MAX_SOURCES} sources are read at once.`);
  const files: WorkspaceFile[] = [];
  // Every source is found before any is read, so that one refusal stops the whole request.
  for (const id of ids) {
    const file = await reader.find(context, id);
    if (!file) throw refused(id);
    if (!(sourceKinds as readonly string[]).includes(file.kind)) {
      throw new WorkspaceError("invalid_input", `${file.name} is a ${file.kind} file. A source is a document, a smart document or a presentation.`);
    }
    files.push(file);
  }
  const list: SourceText[] = [];
  const notices: string[] = [];
  for (const file of files) {
    const whole = (await reader.text(context, file)).trim();
    if (whole.length > SOURCE_TEXT) notices.push(`Only the first ${SOURCE_TEXT.toLocaleString("en-US")} characters of ${file.name} were read.`);
    list.push({ id: file.id, name: file.name, kind: file.kind, text: whole.slice(0, SOURCE_TEXT) });
  }
  return {
    list, notices,
    async authorize() {
      for (const { id } of list) if (!await reader.find(context, id)) throw refused(id);
    },
  };
}

/** Sources as a model is given them: marked as material, each with its name. */
export function sourceBlocks(list: readonly SourceText[]) {
  return list.map((source) => `<source name=${JSON.stringify(source.name)} kind="${source.kind}">\n${source.text || "(empty)"}\n</source>`).join("\n\n");
}
