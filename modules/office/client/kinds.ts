/** The kinds of file the Univer editors make. Each one is an app of its own, with the same id. */
export const officeKinds = ["doc", "smartdoc", "sheet", "slide", "base", "board", "pdf"] as const;
export type OfficeKind = (typeof officeKinds)[number];
