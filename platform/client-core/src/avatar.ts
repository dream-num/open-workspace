import {
  AVATAR_MAX_BASE64_LENGTH,
  avatarMediaTypes,
  type AvatarMediaType,
} from "@open-workspace/core/accounts";
import type { User } from "@open-workspace/core/api";

export const PROFILE_ENDPOINT = "/workspace-api/identity/profile";
export const AVATAR_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";

const AVATAR_CANVAS_SIZE = 256;
const ALLOWED_RASTER_INPUT = new Set<string>(avatarMediaTypes);

export interface ProfileState {
  id: string;
  name: string;
  email?: string;
  picture?: string;
  bio?: string;
  nameCustomized: boolean;
  avatarCustomized: boolean;
  canEditName: boolean;
  canEditAvatar: boolean;
}

/** Loads the signed-in caller's profile and effective organization self-edit permissions, falling back cleanly on error. */
export async function fetchSelfProfile(fallback: User): Promise<ProfileState> {
  try {
    const response = await fetch(window.location.origin + PROFILE_ENDPOINT, { cache: "no-store" });
    if (!response.ok) throw new Error(response.statusText);
    return await response.json() as ProfileState;
  } catch {
    return {
      id: fallback.id,
      name: fallback.name,
      email: fallback.email,
      picture: fallback.picture,
      nameCustomized: false,
      avatarCustomized: Boolean(fallback.picture),
      canEditName: true,
      canEditAvatar: true,
    };
  }
}

/** Square center-crops and resizes a raster image to at most 256x256 WebP (or PNG fallback) for fast avatar upload. */
export async function cropAndEncodeAvatar(file: File): Promise<{ mediaType: AvatarMediaType; dataBase64: string }> {
  if (!ALLOWED_RASTER_INPUT.has(file.type)) {
    throw new Error("workspace.profile.photoUnsupported");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("workspace.profile.photoUnsupported"));
      element.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) throw new Error("workspace.profile.photoUnsupported");
    const side = Math.min(width, height);
    const sx = Math.floor((width - side) / 2);
    const sy = Math.floor((height - side) / 2);
    const target = Math.min(AVATAR_CANVAS_SIZE, side);
    const canvas = document.createElement("canvas");
    canvas.width = target;
    canvas.height = target;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("workspace.profile.photoUnsupported");
    ctx.drawImage(img, sx, sy, side, side, 0, 0, target, target);

    let dataUrl = canvas.toDataURL("image/webp", 0.9);
    let mediaType: AvatarMediaType = "image/webp";
    if (!dataUrl.startsWith("data:image/webp;base64,")) {
      dataUrl = canvas.toDataURL("image/png");
      mediaType = "image/png";
    }
    const comma = dataUrl.indexOf(",");
    const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : "";
    if (!dataBase64 || dataBase64.length > AVATAR_MAX_BASE64_LENGTH) {
      throw new Error("workspace.profile.photoTooLarge");
    }
    return { mediaType, dataBase64 };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
