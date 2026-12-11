import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { deflateSync } from "node:zlib";
import { makePngChunk } from "@open-workspace/core/ai-disclosure";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { askedSize, checkedArea, cropped, sameShape, scaled, SHAPES, shapeOf, windowOf } from "@open-workspace/media-contracts/asks";
import { drawnSize, placed, type ImageArea } from "@open-workspace/media-contracts/draw";
import { changedDocument, identity, type ImageSize, type ImageSource, type ImageTransform } from "@open-workspace/media-contracts/image";
import type { PictureLayer } from "@open-workspace/media-contracts/pictures";
import { decodePngRgba, type AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { mediaEvents } from "./events.ts";
import { headerOf, stateOf, type ImageFiles, type OpenedImage, type State } from "./files.ts";
import { RENDERER_MISSING, type PictureRenderer } from "./renderer.ts";

/*
 * A change a model makes to an image file (P1.4): what is sent, where the answer goes, and what is kept. The result is
 * drawn as the person sees it, so nothing they cut away is sent; the model answers one picture; the renderer takes the
 * new picture out of it, or lays the changed part over the old one and leaves every pixel outside as it was. What comes
 * of it is a new part of the file that its content names as the source, beside the picture that arrived (../contracts/image.ts).
 *
 * All of it is one task: it waits for the models' queue and the renderer's, is cancelled as any task is, and saves only
 * at its end, so that nothing has changed when it fails. Without a model or without the renderer there is no such
 * capability (decisions 0054 and 0016).
 */

export interface AskOptions {
  files: ImageFiles;
  documents: Documents;
  renderer: PictureRenderer;
  models: ModelService | undefined;
  events: Events | undefined;
  tasks: Tasks | undefined;
  disclosure(): AiDisclosurePort | undefined;
}
/** What was asked, for the event: never the words of it. */
export type Change = "background" | "prompt" | "text";
export interface Ask {
  id: string;
  use: string;
  change: Change;
  prompt: string;
  /** A part of the result, as the input gave it. Left out: the whole. */
  area?: unknown;
  base?: number;
  /** What stands around the subject is to be see-through. */
  clear?: boolean;
}
export interface AskedState extends State { notices?: string[] }

/** How far in from its edge a changed part turns into the picture around it: a share of its shorter side, and its bounds in pixels. */
const SOFT = 0.06, LEAST_SOFT = 2, MOST_SOFT = 24;
/** The longest side of the empty picture the mark is drawn on before it is laid over the result, scaled to it. */
const MARK_SIDE = 1536;

/** A picture of one colour, opaque but for one part of it: a mask, or with no part but the whole, an empty picture. */
function flat({ width, height }: ImageSize, clear: ImageArea): Buffer {
  const left = Math.max(0, Math.round(clear.x)), top = Math.max(0, Math.round(clear.y));
  const right = Math.min(width, Math.round(clear.x + clear.width)), bottom = Math.min(height, Math.round(clear.y + clear.height));
  const opaque = Buffer.alloc(width * 4 + 1), cut = Buffer.alloc(width * 4 + 1);
  for (let x = 0; x < width; x++) {
    opaque[x * 4 + 4] = 255;
    cut[x * 4 + 4] = x >= left && x < right ? 0 : 255;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) => y >= top && y < bottom ? cut : opaque));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), makePngChunk("IHDR", header), makePngChunk("IDAT", deflateSync(rows)), makePngChunk("IEND", new Uint8Array())]);
}
const whole = ({ width, height }: ImageSize): ImageArea => ({ x: 0, y: 0, width, height });

/** Whether a picture has anything see-through in it. One that cannot be read here is taken at its word. */
function hasClear(bytes: Uint8Array) {
  const decoded = decodePngRgba(bytes);
  if (!decoded) return true;
  for (let at = 3; at < decoded.rgba.length; at += 4) if (decoded.rgba[at] < 250) return true;
  return false;
}

/** Asks a renderer that is busy or away again for a while: the model's answer is in hand and is not paid for twice. */
async function patiently<Answer>(draw: () => Promise<Answer>, signal?: AbortSignal): Promise<Answer> {
  for (let round = 1; ; round++) {
    try {
      return await draw();
    } catch (error) {
      if (round >= ROUNDS || !(error instanceof WorkspaceError) || (error.code !== "rate_limited" && error.code !== "unavailable")) throw error;
      await wait((error.toBody().retryAfter ?? round) * 1000, undefined, { signal });
    }
  }
}
const ROUNDS = 8;

export function imageAsks({ files, documents, renderer, models, events, tasks, disclosure }: AskOptions) {
  async function availability(use: string, context: ExecutionContext): Promise<Availability> {
    if (!renderer.configured) return { state: "not_configured", reason: RENDERER_MISSING };
    if (!models || !documents.putPart) return { state: "not_configured", reason: "This workspace runs without the models module." };
    return models.available(use, context, "durable-task");
  }

  /** The file an ask is about, for someone who may change it and take its picture out, which sending it to a model does. */
  async function allowed(context: ExecutionContext, id: string) {
    const file = await files.opened(context, id, true), { caller, entry } = file;
    if (entry.protected) throw new WorkspaceError("forbidden", `${entry.name} is a protected file. What it holds is sent to no model.`);
    await documents.protect?.(caller, id, "export");
    if (!await documents.allowed(caller, id, "export")) throw new WorkspaceError("forbidden", `Taking a copy of ${entry.name} is not allowed to you by its settings, so it is sent to no model.`);
    return file;
  }

  /** What the model draws of a picture, with the place of that picture in the answer. */
  async function drawn(ask: Ask, context: ExecutionContext, file: OpenedImage, source: Uint8Array, shown: ImageTransform, area: ImageArea | undefined, signal?: AbortSignal) {
    const size = { width: shown.frame.width, height: shown.frame.height }, shape = shapeOf(size), canvas = SHAPES[shape];
    const { width, height } = file.source;
    const sent = await renderer.draw(source, { type: "image/png", source: { width, height }, transform: shown, canvas }, signal);
    const place = placed(size, canvas), part = area && { ...scaled(area, size, place) };
    const open = part && { ...part, x: part.x + place.x, y: part.y + place.y };
    const answer = await models!.draw({
      use: ask.use, prompt: ask.prompt, shape, signal, markedByCaller: true,
      sourceImage: { bytes: sent.bytes, mediaType: "image/png" },
      ...(open ? { mask: flat(canvas, open) } : {}), ...(ask.clear ? { transparentBackground: true } : {}),
      // Asked again when the call's turn comes: the rights, and that the picture is still the one that is sent.
      authorize: async () => {
        if ((await allowed(context, ask.id)).revision !== file.revision) throw new WorkspaceError("conflict", "The image file was saved while this waited for its turn. Nothing was sent to a model and nothing has changed.");
      },
    }, context).catch((error: unknown) => {
      // An allowance or a budget that is used up is not there again in a minute: the task ends and says so.
      if (error instanceof WorkspaceError && error.code === "rate_limited" && !error.toBody().retryable) throw new WorkspaceError("precondition_failed", error.message, { detail: error.toBody().detail });
      throw error;
    });
    const header = headerOf(answer.bytes);
    if (typeof header === "string" || !sameShape(header, canvas)) throw new WorkspaceError("unsupported", "The model answered with a picture that is not of the shape it was asked for, so nothing was changed. Try again, or ask an administrator to choose another image model.");
    return { bytes: answer.bytes, size: { width: header.width, height: header.height }, place: scaled(open ?? place, canvas, header), notices: answer.notices };
  }

  /** The mark that says a model had a part in a picture, on an empty one of its shape, where the organization shows one. */
  async function mark(workspace: string, use: string, size: ImageSize, locale?: string): Promise<{ layer: PictureLayer; bytes: Uint8Array; label?: string } | undefined> {
    const scale = Math.min(1, MARK_SIDE / Math.max(size.width, size.height));
    const empty = { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
    const marked = await disclosure()!.stampMedia({ workspace, bytes: flat(empty, whole(empty)), mediaType: "image/png", contentKind: "media", modelUse: use, locale });
    if (!marked.explicitApplied) return undefined;
    return { layer: { bytes: marked.bytes.byteLength, to: whole(size) }, bytes: marked.bytes, label: marked.explicitLabel };
  }

  const stopped = async (context: ExecutionContext) => Boolean(context.taskId && (await tasks?.get(context.taskId))?.cancelRequested);

  /**
   * Runs one ask, and stops within a second of someone cancelling it: the queue hears of that when it next renews the
   * task's lease, ten seconds later at most, and a model may have answered and been paid for by then.
   */
  async function run(ask: Ask, context: ExecutionContext, signal?: AbortSignal): Promise<AskedState> {
    const stop = new AbortController();
    const watch = setInterval(() => { void stopped(context).then((yes) => { if (yes) stop.abort(new Error("cancelled")); }, () => undefined); }, 1000);
    try {
      return await changed(ask, context, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
    } finally {
      clearInterval(watch);
    }
  }

  /** One ask to its end: the model's part, the new picture, and the file that holds it. */
  async function changed(ask: Ask, context: ExecutionContext, signal: AbortSignal): Promise<AskedState> {
    const marks = disclosure();
    if (!models || !marks || !documents.putPart) throw new WorkspaceError("not_configured", "This workspace runs without the models module.");
    const { workspace } = context;
    const record = (details: { standards?: Awaited<ReturnType<AiDisclosurePort["stampMedia"]>>["standards"]; explicitLabel?: string } = {}) => marks.recordDisclosure({
      workspace, resourceType: "drive.file", resourceId: ask.id, contentKind: "media", modelUse: ask.use, sourceOrigin: "generated", ...details,
    });
    // The task can be leased again after a crash, and a flow names the step when its task runs several asks: what was
    // saved the first time is the answer, and no model is asked twice for it.
    const eventId = context.taskId && createHash("sha256").update(JSON.stringify([mediaEvents.edited.type, workspace, context.actor.id, context.taskId, context.idempotencyKey])).digest("hex");
    if (eventId && await events?.get(eventId)) {
      const summary = (await marks.summariesFor(workspace, "drive.file", [ask.id])).get(ask.id);
      if (!summary?.containsAiGenerated) await record();
      return stateOf(await files.opened(context, ask.id, false));
    }

    const file = await allowed(context, ask.id);
    if (ask.base !== undefined && ask.base !== file.revision) throw new WorkspaceError("conflict", "The image file was saved since you read it. Read its state again with media.image.get; nothing was sent to a model.");
    const result = { width: file.transform.frame.width, height: file.transform.frame.height }, checked = ask.area === undefined ? undefined : checkedArea(result, ask.area);
    if (checked && "reason" in checked) throw new WorkspaceError("invalid_input", checked.reason);
    // Whatever refuses the file's parts does it before a model is paid for.
    const content = await files.withParts(file), source = await files.sourceBytes(file);
    const area = checked && "area" in checked ? checked.area : undefined, sent = area && windowOf(result, area);
    const shown = sent ? cropped(file.transform, sent) : file.transform;
    const answer = await drawn(ask, context, file, source, shown, area && sent && { ...area, x: area.x - sent.x, y: area.y - sent.y }, signal);
    if (ask.clear && !hasClear(answer.bytes)) throw new WorkspaceError("unsupported", "The model answered with the background still there, so nothing was changed. An administrator can choose an image model that draws on a transparent background.");

    // The whole comes out of the answer alone; a part goes back to its place in the picture it was taken from.
    const { place } = answer;
    const cut: ImageTransform = { ...identity(answer.size), frame: { cx: place.x + place.width / 2, cy: place.y + place.height / 2, width: place.width, height: place.height } };
    const transform = area ? file.transform : cut, width = area ? askedSize(result).width : undefined, size = drawnSize(transform, width);
    const layers: { layer: PictureLayer; bytes: Uint8Array }[] = [];
    if (area) {
      const to = scaled(area, result, size), soft = Math.min(MOST_SOFT, Math.max(LEAST_SOFT, SOFT * Math.min(to.width, to.height)));
      layers.push({ layer: { bytes: answer.bytes.byteLength, from: place, to, replaces: true, soft }, bytes: answer.bytes });
    }
    const label = await mark(workspace, ask.use, size, context.localization?.uiLocale);
    if (label) layers.push(label);
    const { width: across, height: down } = file.source;
    const picture = await patiently(() => renderer.draw(Buffer.concat([area ? source : answer.bytes, ...layers.map((each) => each.bytes)]), {
      type: "image/png", source: area ? { width: across, height: down } : answer.size, transform, ...(width ? { width } : {}), ...(layers.length ? { over: layers.map((each) => each.layer) } : {}),
    }, signal), signal);
    const stamped = await marks.stampMedia({ workspace, bytes: picture.bytes, mediaType: "image/png", contentKind: "media", modelUse: ask.use, forceVisibleLabel: false });

    signal.throwIfAborted();
    const part = await documents.putPart(file.caller, ask.id, { bytes: new Uint8Array(stamped.bytes), mediaType: "image/png", size: stamped.bytes.byteLength });
    const made: ImageSource = { type: "image/png", part: part.name, ...size };
    signal.throwIfAborted();
    if (await stopped(context)) throw new WorkspaceError("precondition_failed", "The change was cancelled.");
    const state = await files.saved(file, changedDocument(content, made), undefined, async () => {
      await events?.publish(context, mediaEvents.edited.type, { id: ask.id, change: ask.change, part: Boolean(area) }, { subject: ask.id, ...(eventId ? { id: eventId } : {}) });
    });
    await record({ standards: stamped.standards, ...(label?.label ? { explicitLabel: label.label } : {}) });
    return { ...state, ...(answer.notices?.length ? { notices: answer.notices } : {}) };
  }

  return { availability, run };
}
export type ImageAsks = ReturnType<typeof imageAsks>;
