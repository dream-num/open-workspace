import type { FormCoverContent } from "@open-workspace/core/api";
import type { FormDefinition, FormSection } from "./types.ts";

/** Keep quiz keys, responses, formatting, attachments and remote addresses out of the cover service. */
export function coverOf(form: Pick<FormDefinition, "title" | "theme" | "sections" | "questions">): FormCoverContent {
  const { theme } = form;
  const first = form.sections.reduce<FormSection | undefined>((current, section) =>
    !current || section.order < current.order ? section : current, undefined);
  const questions = form.questions.filter(q => q.sectionId === first?.id).sort((a, b) => a.order - b.order);
  const content: FormCoverContent = {
    title: form.title.slice(0, 1024),
    accentColor: theme.accentColor,
    backgroundColor: theme.backgroundColor,
    questions: questions.slice(0, 2).map(q => {
      const question = { title: q.title.slice(0, 1024), type: q.type, required: Boolean(q.required) };
      if (q.type === "rating") return { ...question, scale: q.ratingMax ?? 5 };
      if (q.type === "linear_scale") return { ...question, scale: (q.scaleMax ?? 5) - (q.scaleMin ?? 1) + 1 };
      if (q.options?.length) return { ...question, options: q.options.slice(0, q.type === "dropdown" ? 1 : 2).map(o => o.label.slice(0, 128)) };
      return question;
    }),
  };
  if (!theme.headerImageUrl) {
    if (theme.headerImageData) {
      content.headerImageData = theme.headerImageData;
      const position = theme.headerPosition;
      if (position) content.headerPosition = { x: position.x, y: position.y };
    } else if (theme.headerArtwork) content.headerArtwork = theme.headerArtwork;
  }
  return content;
}

// The common subset of the browser and native Canvas contexts.
interface CoverContext {
  save(): void;
  restore(): void;
  scale(x: number, y: number): void;
  fillStyle: unknown;
  strokeStyle: unknown;
  font: string;
  lineWidth: number;
  beginPath(): void;
  roundRect(x: number, y: number, width: number, height: number, radius: number): void;
  rect(x: number, y: number, width: number, height: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  fill(): void;
  stroke(): void;
  clip(): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  measureText(text: string): { width: number };
  fillText(text: string, x: number, y: number): void;
}

export const coverWidth = 320, coverHeight = 240, headerHeight = 82;

/** The gallery places a lazy image over the header area. The service composites it into the WebP. */
export function paintCover(ctx: CoverContext, form: FormCoverContent, width: number, header: boolean) {
  ctx.save();
  ctx.scale(width / coverWidth, width / coverWidth);
  ctx.fillStyle = "#f0ebf8";
  ctx.fillStyle = form.backgroundColor;
  ctx.fillRect(0, 0, coverWidth, coverHeight);

  function card(y: number, height: number) {
    ctx.beginPath();
    ctx.roundRect(18, y, 284, height, 6);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = "#dadce0";
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function label(value: string, y: number, font: string, required = false, x = 32, limit = required ? 240 : 256) {
    ctx.font = font;
    let text = value.slice(0, 512).replace(/\s+/g, " ");
    if (value.length > 512 || ctx.measureText(text).width > limit) {
      const chars = Array.from(text);
      let start = 0, end = chars.length;
      while (start < end) {
        const middle = Math.ceil((start + end) / 2);
        if (ctx.measureText(chars.slice(0, middle).join("") + "…").width <= limit) start = middle;
        else end = middle - 1;
      }
      text = chars.slice(0, start).join("") + "…";
    }
    ctx.fillStyle = "#202124";
    ctx.fillText(text, x, y);
    if (required) {
      ctx.fillStyle = "#b3261e";
      ctx.fillText("*", 36 + ctx.measureText(text).width, y);
    }
  }

  function answer(question: FormCoverContent["questions"][number], y: number) {
    ctx.strokeStyle = "#80868b";
    ctx.beginPath();
    if (question.type === "rating" || question.type === "linear_scale") {
      const count = Math.min(11, question.scale ?? 5);
      if (question.type === "rating") {
        ctx.font = "15px sans-serif";
        ctx.fillStyle = form.accentColor;
        ctx.fillText("★ ".repeat(Math.max(0, count)), 32, y + 5);
      } else {
        for (let i = 0; i < count; i++) {
          ctx.moveTo(43 + i * 19, y);
          ctx.arc(38 + i * 19, y, 5, 0, 2 * Math.PI);
        }
      }
    } else if (question.type === "multiple_choice" || question.type === "checkboxes") {
      const options = question.options ?? [""];
      for (const [index, option] of options.entries()) {
        const x = 32 + index * 128;
        if (question.type === "multiple_choice") {
          ctx.moveTo(x + 11, y);
          ctx.arc(x + 6, y, 5, 0, 2 * Math.PI);
        } else ctx.rect(x + 1, y - 5, 10, 10);
        label(option, y + 4, "13px sans-serif", false, x + 16, 106);
      }
    } else if (question.type === "dropdown") {
      label(question.options?.[0] ?? "", y + 4, "13px sans-serif", false, 32, 210);
      ctx.moveTo(266, y - 3);
      ctx.lineTo(272, y + 3);
      ctx.lineTo(278, y - 3);
    } else {
      ctx.moveTo(32, y + 2);
      ctx.lineTo(180, y + 2);
    }
    ctx.stroke();
  }

  const top = header ? headerHeight + 6 : 14;
  const titleHeight = header ? 38 : 48;
  const questionHeight = header ? 48 : 56;
  const gap = header ? 6 : 10;
  card(top, titleHeight);
  ctx.save();
  ctx.clip();
  ctx.fillStyle = "#673ab7";
  ctx.fillStyle = form.accentColor;
  ctx.fillRect(18, top, 284, 6);
  ctx.restore();
  label(form.title, top + titleHeight / 2 + 9, "bold 18px sans-serif");
  for (const [index, question] of form.questions.entries()) {
    const y = top + titleHeight + gap + (questionHeight + gap) * index;
    card(y, questionHeight);
    label(question.title, y + questionHeight / 2 - 5, "15px sans-serif", question.required);
    answer(question, y + questionHeight / 2 + 12);
  }
  ctx.restore();
}
