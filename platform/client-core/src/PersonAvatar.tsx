import type { AvatarStyle } from "@open-workspace/core/accounts";
import { avatarHash, memberPicture } from "@open-workspace/core/member-portraits";
import { useDefaultAvatarStyle } from "./account";

const tones = [
  "var(--ow-palette-avatar-0, #1a73e8)", "var(--ow-palette-avatar-1, #d93025)",
  "var(--ow-palette-avatar-2, #188038)", "var(--ow-palette-avatar-3, #e37400)",
  "var(--ow-palette-avatar-4, #9334e6)", "var(--ow-palette-avatar-5, #129eaf)",
  "var(--ow-palette-avatar-6, #c2185b)", "var(--ow-palette-avatar-7, #5f6368)",
];

interface AvatarProps {
  user: { id?: string; name: string; email?: string; picture?: string };
  name?: string;
  size: number;
  className?: string;
  avatarStyle?: AvatarStyle;
}

export function Avatar({ user, name = user.name, size, className = "avatar", avatarStyle }: AvatarProps) {
  const defaultStyle = useDefaultAvatarStyle();
  const picture = memberPicture(user.id, user.picture, avatarStyle ?? defaultStyle);
  const circle = { width: size, height: size };
  if (picture) return <img className={className} style={circle} src={picture} alt="" referrerPolicy="no-referrer"/>;
  const source = name.trim() || user.email?.trim() || "";
  const tint = className === "avatar" ? tones[avatarHash(user.id ?? name) % tones.length] : undefined;
  return <span className={className} style={{ ...circle, background: tint, fontSize: Math.round(size * 0.46) }} aria-hidden>
    {[...source][0]?.toLocaleUpperCase() ?? "?"}
  </span>;
}
