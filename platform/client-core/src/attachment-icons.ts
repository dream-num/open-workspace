import { artworkIcon } from "./ui/symbol";
import sprite from "./attachment-marks.svg?no-inline";

const mark = (family: string) => artworkIcon(sprite, `file-${family}`, "0 0 44 44");

export const attachmentIcons = {
  sheet: mark("sheet"), doc: mark("doc"), slide: mark("slide"), md: mark("md"), pdf: mark("pdf"), txt: mark("txt"),
  image: mark("image"), svg: mark("svg"), video: mark("video"), audio: mark("audio"), code: mark("code"), data: mark("data"),
  archive: mark("archive"), email: mark("email"), calendar: mark("calendar"), contact: mark("contact"), unknown: mark("unknown"),
};
