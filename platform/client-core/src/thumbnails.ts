/*
 * Pictures of uploaded images and videos for the file grid, drawn in the browser when a file is uploaded. Kept apart
 * from the rest of the uploads' rules so that the first page does not carry them: Drive loads them when it uploads.
 */

/** A frame from near the start of an uploaded video, as a data URL; `undefined` when the browser cannot play it. */
export async function videoThumbnail(blob: Blob, width = 416) {
  const url = URL.createObjectURL(blob);
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("The video cannot be decoded."));
      window.setTimeout(() => reject(new Error("The video took too long to load.")), 4000);
    });
    // The very first frame is often black, so the picture is taken a little way in.
    await new Promise<void>((resolve) => {
      video.onseeked = () => resolve();
      window.setTimeout(resolve, 1500);
      video.currentTime = Math.min(1, (video.duration || 0) / 4);
    });
    const scale = Math.min(1, width / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/webp", 0.72);
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * A vector picture, which `createImageBitmap` does not decode. It is loaded as an image element's source, where a
 * browser runs none of its scripts and loads nothing it refers to, and only its pixels are kept.
 */
async function vector(blob: Blob, width: number) {
  const url = URL.createObjectURL(blob.type === "image/svg+xml" ? blob : new Blob([blob], { type: "image/svg+xml" }));
  try {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    // One that names no size of its own is drawn as wide as the thumbnail.
    return { picture, width: picture.naturalWidth || width, height: picture.naturalHeight || width, close: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

const PROLOGUE = [["<?xml", ">"], ["<!--", "-->"], ["<!doctype svg", ">"]] as const;
/** Whether a text begins as an SVG: its root after nothing but a declaration and comments. Each character is read once. */
export function beginsAsSvg(start: string) {
  let rest = start.trimStart().toLowerCase();
  for (let next; (next = PROLOGUE.find(([opens]) => rest.startsWith(opens)));) {
    const [opens, closes] = next, end = rest.indexOf(closes, opens.length);
    if (end < 0) return false;
    rest = rest.slice(end + closes.length).trimStart();
  }
  return /^<svg[\s>]/.test(rest);
}

/** Whether the bytes are an SVG, by how they begin: an upload's type is often empty. */
const isVector = async (blob: Blob) => blob.type === "image/svg+xml" || beginsAsSvg(await blob.slice(0, 1024).text());

async function decoded(blob: Blob, width: number) {
  if (await isVector(blob)) return vector(blob, width);
  const picture = await createImageBitmap(blob);
  return { picture, width: picture.width, height: picture.height, close: () => picture.close() };
}

/** A small picture of an uploaded image for the file grid, as a data URL; `undefined` when the browser cannot decode it. */
export async function imageThumbnail(blob: Blob, width = 416) {
  try {
    const bitmap = await decoded(blob, width);
    // A vector drawn small stays sharp when drawn larger, so one that is an icon fills the thumbnail's width, within reason for a tall one.
    const scale = bitmap.picture instanceof Image ? Math.min(width / bitmap.width, 4 * width / bitmap.height) : Math.min(1, width / bitmap.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap.picture, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.toDataURL("image/webp", 0.72);
  } catch {
    return undefined;
  }
}
