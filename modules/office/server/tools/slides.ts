import { slideElementText } from "../slide-text.ts";
import { generateRandomId, ImageSourceType, LocaleType } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import {
  applySlideElementPlainText, CreateSlideByLayoutCommand, getSlidesEmptySnapshot, PageElementTypeEnum, PlaceholderTypeEnum, SlidePageLayoutTypeEnum,
  type ISlideData, type ISlideImageElement, type ISlidePage, type ISlidePageElement, type ISlidePlaceholderElement,
} from "@univerjs-pro/slides";
import { fitSlideImageBox, type Box } from "../generate/illustration.ts";
import { ToolInputError } from "./define.ts";

/*
 * What a program does with a presentation, through the Facade of Univer's Slides: read the slides and the text on
 * them, add slides made from the presentation's layouts with their title and body filled in, and change, move,
 * copy and delete slides, as a person does in the editor's filmstrip and on a slide's placeholders.
 *
 * A slide follows a layout, as in Google Slides: "Title and body" puts a title placeholder at the top and a body
 * placeholder below it, whose lines are bullets. The text a person or a program puts in a placeholder is an element
 * of the slide that names the layout's placeholder and takes its place.
 */

export type Presentation = ReturnType<FUniver["createPresentation"]>;
type Slide = NonNullable<ReturnType<Presentation["getSlideByIndex"]>>;

export class SlideError extends ToolInputError {}

/** The layouts a program may make a slide from, as Google Slides names them, and the SDK's layout for each. */
export const layouts = {
  title: SlidePageLayoutTypeEnum.Title,
  title_and_body: SlidePageLayoutTypeEnum.TitleAndBody,
  title_only: SlidePageLayoutTypeEnum.TitleOnly,
  section_header: SlidePageLayoutTypeEnum.SectionHeader,
  two_columns: SlidePageLayoutTypeEnum.TwoColumns,
  blank: SlidePageLayoutTypeEnum.Blank,
} as const;
export type Layout = keyof typeof layouts;
const layoutName = (type: string | undefined) => (Object.entries(layouts) as [Layout, string][]).find(([, value]) => value === type)?.[0];

/** Where a placeholder's text goes, by what the placeholder is for. */
const TITLES: string[] = [PlaceholderTypeEnum.Title, PlaceholderTypeEnum.CenterTitle];
const BODIES: string[] = [PlaceholderTypeEnum.Body, PlaceholderTypeEnum.Subtitle, PlaceholderTypeEnum.Text];

export function openPresentation(api: FUniver, id: string, name: string, snapshot: unknown): Presentation {
  // A file nobody has opened yet is the presentation a new one is: one empty slide on the default layouts.
  const data = (snapshot as ISlideData | undefined) ?? getSlidesEmptySnapshot(id, LocaleType.EN_US, name);
  return api.createPresentation({ ...data, id, name });
}

/** What a placeholder is for, as a program names it: title, body, subtitle or text. */
const roleOf = (element: ISlidePageElement) => element.type === PageElementTypeEnum.Placeholder ? element.placeholder.type : undefined;

export interface SlideElementView {
  id: string;
  type: string;
  /** For a placeholder: what it holds, such as title or body. */
  role?: string;
  text?: string;
  left: number; top: number; width: number; height: number;
}
export interface SlideView { id: string; number: number; layout?: string; notes?: string; elements: SlideElementView[] }
export interface PresentationView { name: string; width: number; height: number; slides: SlideView[] }

function slideView(presentation: Presentation, slide: Slide, number: number, names?: ReadonlyMap<string, string>): SlideView {
  const data = slide.getData();
  const layoutType = data.layoutPageId ? presentation.save().layoutPages?.[data.layoutPageId]?.layoutType : undefined;
  const elements = (data.elementOrder ?? []).map((id) => data.elements[id]).filter(Boolean).map((element): SlideElementView => {
    const { left = 0, top = 0, width = 0, height = 0 } = element.transform ?? {};
    const role = roleOf(element);
    const text = slideElementText(element, names);
    return { id: element.id, type: element.type, ...(role ? { role } : {}), ...(text ? { text } : {}), left, top, width, height };
  });
  const layout = layoutName(layoutType) ?? layoutType;
  return { id: data.id, number, ...(layout ? { layout } : {}), ...(data.speakerNotes ? { notes: data.speakerNotes } : {}), elements };
}

/** Every slide in order, or one native slide at its current position. */
export function readPresentation(presentation: Presentation, slideId?: string, names?: ReadonlyMap<string, string>): PresentationView {
  const { width, height } = presentation.getPageSize();
  const deck = { name: presentation.getName(), width, height };
  const slides = presentation.getSlides();
  if (slideId === undefined) return { ...deck, slides: slides.map((slide, index) => slideView(presentation, slide, index + 1, names)) };
  const index = slides.findIndex(slide => slide.getId() === slideId);
  if (index < 0) throw new SlideError("The selected slide is no longer available.");
  return { ...deck, slides: [slideView(presentation, slides[index], index + 1, names)] };
}

/** A reviewed title names an existing native slide literally, including IDs made solely of digits. */
export function reviewSlideTitle(presentation: Presentation, slideId: string, replacement?: string) {
  const slide = presentation.getSlides().find(page => page.getId() === slideId);
  if (!slide) throw new SlideError("The selected slide is no longer available.");
  const { elements, elementOrder = [] } = slide.getData();
  const title = elementOrder.map(id => elements[id]).find((element): element is ISlidePlaceholderElement =>
    element?.type === PageElementTypeEnum.Placeholder && TITLES.includes(element.placeholder.type));
  const config = title?.placeholder.textConfig;
  if (!title?.text?.trim() || (config?.textData && !title.custom?.brief) || config?.textDataByLevel) {
    throw new SlideError("Select a slide with a plain-text title.");
  }
  if (replacement === undefined) return title.text;
  const current = slide.getElementById(title.id);
  if (!current || !replacement.trim()) throw new SlideError("A replacement title must contain text.");
  const index = elementOrder.indexOf(title.id);
  slide.deleteElement(current);
  slide.insertElement(withWording(title, replacement), index);
  return replacement;
}

/** A slide by its number, counted from 1 as the filmstrip counts them, or by its id. */
function slideAt(presentation: Presentation, given: string | number | undefined): { slide: Slide; index: number } {
  if (given === undefined || given === "") throw new SlideError("Say which slide in `slide`: its number, counted from 1, or its id.");
  const slides = presentation.getSlides();
  let index = typeof given === "number" ? given - 1 : slides.findIndex((slide) => slide.getId() === given);
  // SDK slide IDs can contain only digits. Fall back to a filmstrip number only when no ID matches.
  if (index < 0 && typeof given === "string" && /^\d+$/.test(given)) index = Number(given) - 1;
  const slide = slides[index];
  if (!slide) throw new SlideError(`There is no slide ${given}. The presentation has ${slides.length} slide${slides.length === 1 ? "" : "s"}, numbered from 1.`);
  return { slide, index };
}

/** Replacing a brief's words must retain their contrast against the slide background. */
function withWording(element: ISlidePlaceholderElement, text: string) {
  const style = element.placeholder.textConfig?.textData?.documentStyle;
  if (element.custom?.brief && style) {
    return applySlideElementPlainText(element, text, {
      textStyle: style.textStyle, horizontalAlign: style.renderConfig?.horizontalAlign, verticalAlign: style.renderConfig?.verticalAlign,
    }) ?? { ...element, text };
  }
  const { textConfig: _text, ...placeholder } = element.placeholder;
  return { ...element, placeholder, text };
}

/** The layout page a slide follows, with its placeholders. */
function layoutOf(presentation: Presentation, slide: Slide) {
  const id = slide.getData().layoutPageId;
  return id ? presentation.save().layoutPages?.[id] : undefined;
}

/**
 * Puts text in the placeholder of the slide that `roles` names. The slide's own element for it is made again with the
 * new text, where it was in the order; a placeholder the slide has not filled yet is filled from its layout. The
 * body's lines are its paragraphs, which the layout makes bullets.
 */
function fillPlaceholder(presentation: Presentation, slide: Slide, roles: string[], text: string, what: string) {
  const data = slide.getData();
  const order = data.elementOrder ?? [];
  const own = order.map((id) => data.elements[id]).find((element): element is ISlidePlaceholderElement => element?.type === PageElementTypeEnum.Placeholder && roles.includes(element.placeholder.type));
  const source = own?.placeholder ?? Object.values(layoutOf(presentation, slide)?.elements ?? {})
    .find((element): element is ISlidePlaceholderElement => element.type === PageElementTypeEnum.Placeholder && roles.includes(element.placeholder.type))?.placeholder;
  if (!source) throw new SlideError(`This slide's layout has no place for ${what}. Choose a layout that has one, such as title_and_body.`);
  const layoutElement = Object.values(layoutOf(presentation, slide)?.elements ?? {}).find((element) => element.type === PageElementTypeEnum.Placeholder && element.placeholder.id === source.id);
  const transform = own?.transform ?? source.transform ?? layoutElement?.transform;
  if (!transform) throw new SlideError(`The layout's place for ${what} has no position.`);
  const index = own ? order.indexOf(own.id) : order.length;
  if (own) {
    const current = slide.getElementById(own.id);
    if (current) slide.deleteElement(current);
  }
  const element: ISlidePlaceholderElement = own ?? { id: generateRandomId(6), type: PageElementTypeEnum.Placeholder, placeholder: source, transform };
  slide.insertElement(withWording(element, text.replace(/\r\n?/g, "\n")), index);
}

export interface NewSlide { layout?: Layout; title?: string; body?: string; notes?: string }

/** A presentation as it is made: its first slide, still empty, and nothing else. */
const untouched = (presentation: Presentation) => {
  const slides = presentation.getSlides();
  if (slides.length !== 1) return false;
  const data = slides[0].getData();
  return !(data.elementOrder ?? []).length && !data.speakerNotes;
};

/**
 * Adds slides at `at` (counted from 1; the end when left out), each on its layout with its title, body and speaker
 * notes. A presentation that holds nothing but the empty slide it was made with has that slide replaced, as a new
 * deck's first slide is the one a person starts typing in.
 */
export async function addSlides(api: FUniver, presentation: Presentation, wanted: NewSlide[], at?: number) {
  if (!Array.isArray(wanted) || !wanted.length) throw new SlideError("slides must list at least one slide.");
  if (wanted.length > 100) throw new SlideError("At most 100 slides are added at once.");
  const empty = untouched(presentation) ? presentation.getSlides()[0] : undefined;
  const active = empty ? undefined : presentation.getActiveSlide();
  const count = presentation.getSlides().length;
  if (at !== undefined && (!Number.isInteger(at) || at < 1 || at > count + 1)) throw new SlideError(`at is a slide number from 1 to ${count + 1}.`);
  let index = (at ?? count + 1) - 1;
  for (const entry of wanted) {
    const layout = entry.layout ?? (entry.body === undefined && entry.title !== undefined && !index && !empty ? "title" : "title_and_body");
    if (!(layout in layouts)) throw new SlideError(`${layout} is not a layout. The layouts are ${Object.keys(layouts).join(", ")}.`);
    const made = await api.executeCommand(CreateSlideByLayoutCommand.id, { unitId: presentation.getId(), layoutType: layouts[layout], insertIndex: index });
    const slide = made ? presentation.getSlideByIndex(index) : null;
    if (!slide) throw new SlideError("The slide could not be added.");
    if (entry.title?.trim()) fillPlaceholder(presentation, slide, TITLES, entry.title.trim(), "a title");
    if (entry.body?.trim()) fillPlaceholder(presentation, slide, BODIES, entry.body.trim(), "body text");
    if (entry.notes?.trim()) slide.setSpeakerNotes(entry.notes.trim());
    index += 1;
  }
  if (empty) presentation.deleteSlide(empty);
  // CreateSlideByLayoutCommand activates each new slide as it runs; leave a new deck on slide 1 and keep an existing deck's active slide.
  const keep = active ?? presentation.getSlideByIndex(0);
  if (keep) presentation.setActiveSlide(keep);
  return readPresentation(presentation);
}

export const slideChanges = ["set_title", "set_body", "set_text", "set_notes", "move", "duplicate", "delete", "delete_element"] as const;
export type SlideChange = (typeof slideChanges)[number];

/** A copy of a slide, with ids of its own for it and everything on it. */
function copyOf(slide: Slide): Partial<ISlidePage> {
  const { id: _id, elements, elementOrder = [], ...rest } = slide.getData();
  const ids = new Map(elementOrder.map((id) => [id, generateRandomId(6)]));
  const copied: Record<string, ISlidePageElement> = {};
  for (const [id, element] of Object.entries(elements)) {
    const fresh = ids.get(id) ?? generateRandomId(6);
    // A group names its children by id, which change with the copy.
    copied[fresh] = { ...structuredClone(element), id: fresh, ...(element.type === PageElementTypeEnum.Group ? { children: element.children.map((child) => ids.get(child) ?? child) } : {}) } as ISlidePageElement;
  }
  return { ...structuredClone(rest), elements: copied, elementOrder: elementOrder.map((id) => ids.get(id) ?? id) };
}

/**
 * Puts one reviewed slide into a presentation (BP19, GEN-003), as Gemini's Insert and Replace do: after the slide
 * named, or at the end without one; or in place of the slide named, which is removed. Answers the new slide.
 */
export async function placeSlide(api: FUniver, presentation: Presentation, wanted: NewSlide, mode: "insert" | "replace", slideId?: string) {
  const before = presentation.getSlides();
  const index = slideId === undefined ? -1 : before.findIndex((slide) => slide.getId() === slideId);
  if (slideId !== undefined && index < 0) throw new SlideError("The selected slide is no longer available.");
  if (mode === "replace" && index < 0) throw new SlideError("Replacing needs the native ID of the slide to replace.");
  if (!wanted.title?.trim() && !wanted.body?.trim()) throw new SlideError("A slide to put in needs a title or text.");
  const known = new Set(before.map((slide) => slide.getId()));
  await addSlides(api, presentation, [wanted], index < 0 ? undefined : index + 2);
  // Adding to a presentation that held only its first empty slide removed that slide already.
  const replaced = mode === "replace" ? presentation.getSlides().find((slide) => slide.getId() === slideId) : undefined;
  if (replaced) presentation.deleteSlide(replaced);
  const made = presentation.getSlides().findIndex((slide) => !known.has(slide.getId()));
  if (made < 0) throw new SlideError("The slide could not be added.");
  return slideView(presentation, presentation.getSlides()[made], made + 1);
}

/** Changes one slide, or the order of the slides. */
export function changeSlide(presentation: Presentation, change: SlideChange, given: { slide?: string | number; element?: string; text?: string; to?: number }) {
  const { slide, index } = slideAt(presentation, given.slide);
  const text = () => {
    if (typeof given.text !== "string") throw new SlideError("Give the text in `text`.");
    return given.text;
  };
  switch (change) {
    case "set_title": fillPlaceholder(presentation, slide, TITLES, text(), "a title"); break;
    case "set_body": fillPlaceholder(presentation, slide, BODIES, text(), "body text"); break;
    case "set_notes": slide.setSpeakerNotes(given.text?.trim() ? given.text : undefined); break;
    case "set_text": {
      const element = given.element ? slide.getData().elements[given.element] : undefined;
      if (!element) throw new SlideError(`Name the element in \`element\`, by an id office.slide.read gives for slide ${index + 1}.`);
      if (element.type === PageElementTypeEnum.Placeholder) {
        fillPlaceholder(presentation, slide, [element.placeholder.type], text(), "this text");
      } else if (element.type === PageElementTypeEnum.Shape) {
        const shape = slide.getShape(element.id);
        if (!shape) throw new SlideError("That shape cannot hold text.");
        shape.getText().setText(text());
      } else throw new SlideError(`A ${element.type} element holds no text a program can set here.`);
      break;
    }
    case "move": {
      const count = presentation.getSlides().length;
      if (!Number.isInteger(given.to) || given.to! < 1 || given.to! > count) throw new SlideError(`Say where in \`to\`: a slide number from 1 to ${count}.`);
      presentation.moveSlide(slide, given.to! - 1);
      break;
    }
    case "duplicate": presentation.insertSlide(index + 1, copyOf(slide)); break;
    case "delete":
      if (presentation.getSlides().length < 2) throw new SlideError("A presentation keeps at least one slide.");
      presentation.deleteSlide(slide);
      break;
    case "delete_element": {
      const element = given.element ? slide.getElementById(given.element) : null;
      if (!element) throw new SlideError(`There is no element ${given.element ?? ""} on slide ${index + 1}. office.slide.read lists them.`);
      slide.deleteElement(element);
      break;
    }
    default: throw new SlideError(`${String(change)} is not a change. The changes are ${slideChanges.join(", ")}.`);
  }
  return readPresentation(presentation);
}

export interface SlideImagePlacement {
  slideId?: string;
  source: string;
  sourceType: ImageSourceType;
  intrinsic: { width: number; height: number };
  alt: string;
  box?: Partial<Box>;
}

/**
 * Inserts one image element onto a slide (BP19; GEN-009, GEN-011), positioned cleanly inside the slide canvas without
 * overflowing. Uses a single native `slide.insertElement` mutation so collaboration and version history treat it as
 * one atomic change.
 */
export function placeSlideImage(presentation: Presentation, input: SlideImagePlacement) {
  const slides = presentation.getSlides();
  if (!slides.length) throw new SlideError("This presentation has no slides.");
  const index = input.slideId !== undefined
    ? slides.findIndex((slide) => slide.getId() === input.slideId)
    : 0;
  if (index < 0) throw new SlideError("The selected slide is no longer available.");
  const slide = slides[index];
  const data = slide.getData();
  const occupied: Box[] = (data.elementOrder ?? [])
    .map((id) => data.elements[id])
    .filter((element): element is ISlidePageElement => Boolean(element && element.visible !== false && element.transform))
    .map((element) => ({
      left: element.transform!.left ?? 0,
      top: element.transform!.top ?? 0,
      width: element.transform!.width ?? 0,
      height: element.transform!.height ?? 0,
    }));
  const page = presentation.getPageSize();
  const box = fitSlideImageBox(page, input.intrinsic, input.box, occupied);
  const built = slide.newImage()
    .setSource(input.source, input.sourceType)
    .setAbsolutePosition(box.left, box.top)
    .setSize(box.width, box.height)
    .build();
  const element: ISlideImageElement = {
    ...built.element,
    name: input.alt,
    description: input.alt,
  };
  const inserted = slide.insertElement(element);
  if (!inserted) throw new SlideError("The illustration could not be inserted into this slide.");
  return {
    slide: slideView(presentation, slide, index + 1),
    element: {
      id: inserted.getId(),
      type: "image" as const,
      left: box.left,
      top: box.top,
      width: box.width,
      height: box.height,
      alt: input.alt,
      sourceType: input.sourceType,
    },
  };
}

/** The few lines a file list shows of a presentation: the text of its first slide. */
export function previewOf(presentation: Presentation) {
  const first = presentation.getSlides()[0];
  if (!first) return "";
  return slideView(presentation, first, 1).elements.flatMap((element) => element.text?.split("\n") ?? []).filter(Boolean).slice(0, 6).join("\n");
}
