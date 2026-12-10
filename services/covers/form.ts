import type { FormCoverContent } from "@open-workspace/core/api";
export const formCoverSchema = {
  type: "object", required: ["title", "accentColor", "backgroundColor", "questions"],
  properties: {
    title: { type: "string" }, accentColor: { type: "string" }, backgroundColor: { type: "string" },
    questions: { type: "array", maxItems: 2, items: {
      type: "object", required: ["title", "type", "required"],
      properties: { title: { type: "string" }, type: { type: "string" }, required: { type: "boolean" } },
    } },
  },
};

/** Draw only the saved form definition. This path never initializes the browser renderer. */
export async function drawFormCover(form: FormCoverContent) {
  const { createCanvas } = await import("@napi-rs/canvas");
  const canvas = createCanvas(960, 720);
  const ctx = canvas.getContext("2d");
  ctx.scale(3, 3);
  ctx.fillStyle = "#f0ebf8";
  ctx.fillStyle = form.backgroundColor;
  ctx.fillRect(0, 0, 320, 240);

  function card(y: number, height: number) {
    ctx.beginPath();
    ctx.roundRect(18, y, 284, height, 6);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = "#dadce0";
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function label(value: string, y: number, font: string, required = false) {
    ctx.font = font;
    const limit = required ? 240 : 256;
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
    ctx.fillText(text, 32, y);
    if (required) {
      ctx.fillStyle = "#b3261e";
      ctx.fillText("*", 36 + ctx.measureText(text).width, y);
    }
  }

  card(14, 48);
  ctx.save();
  ctx.clip();
  ctx.fillStyle = "#673ab7";
  ctx.fillStyle = form.accentColor;
  ctx.fillRect(18, 14, 284, 6);
  ctx.restore();
  label(form.title, 47, "bold 18px sans-serif");
  for (const [index, question] of form.questions.entries()) {
    const y = 72 + 66 * index;
    card(y, 56);
    label(question.title, y + 23, "15px sans-serif", question.required);
    ctx.strokeStyle = "#80868b";
    ctx.beginPath();
    if (question.type === "multiple_choice") ctx.arc(38, y + 40, 5, 0, 2 * Math.PI);
    else if (question.type === "checkboxes") ctx.rect(33, y + 35, 10, 10);
    else { ctx.moveTo(32, y + 42); ctx.lineTo(152, y + 42); }
    ctx.stroke();
  }
  return canvas.encode("webp", 86);
}
