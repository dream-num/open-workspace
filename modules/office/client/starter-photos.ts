import facade from "./starter-photos/facade.webp?no-inline";
import wheel from "./starter-photos/wheel.webp?no-inline";
import soda from "./starter-photos/soda.webp?no-inline";
import atelier from "./starter-photos/atelier.webp?no-inline";
import pour from "./starter-photos/pour.webp?no-inline";
import river from "./starter-photos/river.webp?no-inline";
import concert from "./starter-photos/concert.webp?no-inline";
import garden from "./starter-photos/garden.webp?no-inline";
import cast from "./starter-photos/cast.webp?no-inline";
import graduate from "./starter-photos/graduate.webp?no-inline";
import swatch from "./starter-photos/swatch.webp?no-inline";
import baristas from "./starter-photos/baristas.webp?no-inline";
import reading from "./starter-photos/reading.webp?no-inline";
import sea from "./starter-photos/sea.webp?no-inline";
import ginger from "./starter-photos/ginger.webp?no-inline";
import matcha from "./starter-photos/matcha.webp?no-inline";
import summit from "./starter-photos/summit.webp?no-inline";
import atrium from "./starter-photos/atrium.webp?no-inline";
import trail from "./starter-photos/trail.webp?no-inline";
import nightbus from "./starter-photos/nightbus.webp?no-inline";
import lamp from "./starter-photos/lamp.webp?no-inline";
import maker from "./starter-photos/maker.webp?no-inline";
import panels from "./starter-photos/panels.webp?no-inline";
import wind from "./starter-photos/wind.webp?no-inline";
import fashion from "./starter-photos/fashion.webp?no-inline";
import sofa from "./starter-photos/sofa.webp?no-inline";
import desk from "./starter-photos/desk.webp?no-inline";
import council from "./starter-photos/council.webp?no-inline";
import lilies from "./starter-photos/lilies.webp?no-inline";
import prism from "./starter-photos/prism.webp?no-inline";
import moss from "./starter-photos/moss.webp?no-inline";
import milliner from "./starter-photos/milliner.webp?no-inline";

const photographs = { facade, wheel, soda, atelier, pour, river, concert, garden, cast, graduate, swatch, baristas, reading, sea, ginger, matcha, summit, atrium, trail, nightbus, lamp, maker, panels, wind, fashion, sofa, desk, council, lilies, prism, moss, milliner };
export type Photograph = keyof typeof photographs;

/** A created file owns its picture. Fit the photograph to the requested frame before embedding the bytes. */
export async function printedPhoto(name: Photograph, width: number, height: number) {
  const image = document.createElement("img");
  image.src = photographs[name];
  await image.decode();
  const scale = Math.min(image.naturalWidth / width, image.naturalHeight / height);
  const w = Math.round(width * scale), h = Math.round(height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d")!;
  const horizontal = name === "lamp" || name === "milliner" ? 1 : name === "nightbus" ? 0.78 : 0.5;
  const focus = name === "baristas" ? 0.1 : name === "pour" || name === "soda" ? 0.04 : 0.5;
  context.drawImage(image, (image.naturalWidth - w) * horizontal, (image.naturalHeight - h) * focus, w, h, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.92);
}
