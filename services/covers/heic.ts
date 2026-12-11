import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { animated, pictureHeader, sniffed, type PictureRefusal } from "@open-workspace/media-contracts/pictures";
import { heldBy, limited } from "./limited.ts";

/*
 * HEIC, for an operator who adds a reader of it (decision 0103, point 4). Nothing that decodes HEVC is part of this
 * service, its packages or its image. Whoever runs it may name a program they installed, and the service hands it one
 * picture at a time and takes a PNG from it, which is then decoded like any other picture nobody vouches for.
 *
 * The program is the service's own configuration: no request and no setting of the workspace reaches it. It is started
 * without a shell, with nothing in its environment, in a directory of its own that goes with it, and is ended, with
 * whatever it started, at the limits every picture has.
 */

export const HEIC_DECODER = "WORKSPACE_PICTURES_HEIC_DECODER";

export interface HeicDecoder {
  /** The program's absolute path. */
  program: string;
  /** The one way it is called: the picture's file, and the PNG it is to write. */
  arguments(input: string, output: string): string[];
  /**
   * Whether the pixels it writes are upright. An orientation it copies into the PNG as well is then not applied again.
   * `sips` writes them as they are coded and leaves the orientation for whoever shows them.
   */
  turns: boolean;
}

/** The program the operator named, checked as the service starts; `undefined` when none is named. */
export function heicDecoderFrom(env: NodeJS.ProcessEnv): HeicDecoder | undefined {
  const program = env[HEIC_DECODER]?.trim();
  if (!program) return undefined;
  try {
    if (!isAbsolute(program) || !statSync(program).isFile()) throw new Error();
    accessSync(program, constants.X_OK);
  } catch {
    throw new Error(`${HEIC_DECODER} is the absolute path of one program installed here, without arguments.`);
  }
  return basename(program) === "sips"
    ? { program, arguments: (input, output) => ["-s", "format", "png", input, "--out", output], turns: false }
    : { program, arguments: (input, output) => [input, output], turns: true };
}

export interface HeicLimits { maxBytes: number; maxSide: number; maxPixels: number; maxMemoryBytes: number }

/** The most a PNG of this many pixels takes: 16 bits for each of four channels, uncompressed, and what is said about them. */
const mostBytes = (pixels: number) => pixels * 8 + 4 * 1024 * 1024;

/** What the program wrote, when it is a file of its own and no larger than it may be. */
async function written(path: string, most: number) {
  // Not through a link, and without waiting for whoever would write into a pipe.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  try {
    const about = await file?.stat();
    return about?.isFile() && about.size <= most ? await file!.readFile() : undefined;
  } finally {
    await file?.close();
  }
}

/** A HEIC picture as a PNG, by the operator's program, or why not. Its size is asked of its header before the program sees it. */
export async function heicAsPng(bytes: Uint8Array, decoder: HeicDecoder, limits: HeicLimits, until: number, signal?: AbortSignal): Promise<Buffer | PictureRefusal> {
  if (animated(bytes)) return "animated";
  const size = pictureHeader(bytes)?.size;
  if (!size) return "decode";
  if (size.width > limits.maxSide || size.height > limits.maxSide || size.width * size.height > limits.maxPixels) return "large";
  // What it writes is a source like any other, so it is held to the bytes of one as well.
  const most = Math.min(mostBytes(size.width * size.height), limits.maxBytes);
  const directory = await mkdtemp(join(tmpdir(), "workspace-picture-"));
  try {
    const input = join(directory, "picture.heic"), output = join(directory, "picture.png");
    await writeFile(input, bytes, { mode: 0o600 });
    // A process group of its own, so that what the program starts ends with it.
    const child = spawn(decoder.program, decoder.arguments(input, output), { cwd: directory, env: {}, stdio: "ignore", detached: true });
    const end = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); } };
    const { code, ended } = await limited(child, {
      until, signal, end,
      async passed() {
        if ((await heldBy(child.pid!, true) ?? 0) > limits.maxMemoryBytes) return "memory";
        const sizes = await Promise.all((await readdir(directory).catch(() => [])).map(async (name) => (await stat(join(directory, name)).catch(() => undefined))?.size ?? 0));
        return sizes.reduce((sum, length) => sum + length, 0) > bytes.length + most ? "decode" : undefined;
      },
    }).finally(() => { if (child.pid) end(); });
    if (ended) return ended;
    if (code !== 0) {
      // Whoever runs the service learns that their program fails; which picture it was is not theirs to know.
      console.warn(`The HEIC reader ended with code ${code}.`);
      return "decode";
    }
    const png = await written(output, most);
    return png && sniffed(png) === "image/png" ? png : "decode";
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
