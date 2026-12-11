export const portraitCollections = {
  team: [2, 62, 3, 7, 44, 8, 10, 21, 1, 17, 94, 60, 25, 97, 43, 24, 46, 85, 9, 28, 95, 90, 59, 86],
  office: [101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115],
  tech: [116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130],
} as const;
export type PortraitCollection = keyof typeof portraitCollections;
export const memberPortraitIds = [...portraitCollections.team, ...portraitCollections.office, ...portraitCollections.tech] as const;
export type MemberPortraitId = (typeof memberPortraitIds)[number];

export function memberPortraitUrl(id: MemberPortraitId) {
  return `/avatars/${id < 101 ? "avatarly" : "fluent"}/${id}.webp`;
}

export function avatarHash(id: string): number {
  let hash = 7;
  for (const letter of id) hash = (Math.imul(hash, 31) + letter.codePointAt(0)!) >>> 0;
  return hash;
}

export function memberPicture(id: string | undefined, picture: string | undefined, style: "portraits" | "initials" = "portraits") {
  if (picture || !id || style === "initials") return picture;
  return memberPortraitUrl(memberPortraitIds[avatarHash(id) % memberPortraitIds.length]);
}
