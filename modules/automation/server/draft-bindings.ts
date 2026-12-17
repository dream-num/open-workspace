import { aiSteps, type FlowPlan, type FlowPlanStep } from "@open-workspace/automation-contracts/ai";
import { expressionBody, isExpression, parse, references, valueOf, writePath } from "@open-workspace/automation-contracts/expression";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { allMeetings, calendarDays, chineseMeetingOffset, chineseSchedule, dayRange, extractLiteral, primaryCalendar, threadSubject } from "./starter-words.zh-CN.ts";

/** Only a single whole day can supply both bounds. Keep ranges and partial days for the planner. */
export function calendarDay(description: string) {
  if (dayRange.test(description) || /\b(from .+ to|between|morning|afternoon|evening|next \d+|last \d+)\b/i.test(description)) return;
  const words: string[] = description.toLowerCase().match(/[a-z]+/g) ?? [];
  const days = (Object.keys(calendarDays) as (keyof typeof calendarDays)[]).filter(day =>
    calendarDays[day].test(description) || words.includes(day));
  return days.length === 1 ? days[0] : undefined;
}

export function dayInputs(day: keyof typeof calendarDays) {
  const bound = (edge: string) => valueOf([{ variable: "workflow", path: ["input", "schedule", day, edge] }]);
  return { from: bound("start"), to: bound("end") };
}

/** Read only the trigger clause. Numbers in later actions must never change the deadline. */
export function meetingRequest(description: string) {
  const clause = description.split(/[,，。;；\n]/, 1)[0];
  const match = /\b(\d+)\s+(minutes?|hours?)\s+(before|after)\b[^,]{0,40}\b(?:meetings?|events?)\s+(starts?|ends?)\b/i.exec(clause);
  const offset = match ? {
    anchor: /^end/i.test(match[4]) ? "end" as const : "start" as const,
    minutes: Number(match[1]) * (/hour/i.test(match[2]) ? 60 : 1) * (/before/i.test(match[3]) ? -1 : 1),
  } : chineseMeetingOffset(clause);
  return {
    offset,
    primary: primaryCalendar.test(clause) || /\b(?:primary|my default) calendar\b/i.test(clause),
    every: allMeetings.test(clause) || /\b(?:each|every|all) (?:meetings?|events?)\b/i.test(clause),
  };
}

/** A thread may include replies with a different subject. Bind only reads of the current message in its own loop. */
function bindMessage(steps: FlowPlanStep[], threads: ReadonlySet<string>) {
  const visible = new Set(threads);
  function bind(value: string) {
    if (!visible.size || !value.includes(".subject")) return value;
    // Check parsed references even inside concatenation or interpolation. Text can mention a path literally.
    let paths: ReturnType<typeof references>;
    try { paths = references(parse(isExpression(value) ? expressionBody(value) : value)); }
    catch { return value; } // The verifier reports malformed expressions to the planner.
    const reads = new Map<string, { thread: string; count: number }>();
    for (const ref of paths) {
      const [name, field, index, part] = ref.path;
      if (ref.variable !== "context" || typeof name !== "string" || !visible.has(name)) continue;
      const subject = field === "subject" && ref.path.length === 2;
      const firstSubject = field === "messages" && index === 0 && part === "subject" && ref.path.length === 4;
      if (!subject && !firstSubject) continue;
      const path = writePath(ref);
      const thread = writePath({ variable: "context", path: [name] });
      reads.set(path, { thread, count: (reads.get(path)?.count ?? 0) + 1 });
    }
    for (const [path, { thread, count }] of reads) {
      if (value.split(path).length !== count + 1) continue;
      value = value.replaceAll(path, () => `(${thread}.messages | map(select(.id == $item)) | .[0].subject)`);
    }
    return value;
  }
  for (const step of steps) {
    if (step.kind === "checkIf") {
      step.when = bind(conditionText(step.when));
      bindMessage(step.yes.steps, visible);
      bindMessage(step.otherwise.steps, visible);
    } else if (step.kind === "step") {
      const input = step.input;
      if (!input) continue;
      for (const [field, value] of Object.entries(input)) {
        if (typeof value === "string" && value.trim().startsWith("${")) input[field] = bind(value);
      }
      if (step.function.split(":")[0] === "mail.thread.get" && typeof input.message === "string" && /^\$\{\s*\$item\s*\}$/.test(input.message)) {
        visible.add(step.name);
      }
    }
  }
}

/** A single unescaped string in a model-written comparison may use SQL-style quotes. */
export function conditionText(source: string) {
  if (source.includes('"') || source.includes("\\")) return source;
  return source.replace(/^(.*(?:==|!=|\bcontains\()\s*)'([^']*)'(\s*\)?\s*\}?\s*)$/, (_match, before, text, after) =>
    before + JSON.stringify(text) + after);
}

export function bindDraft(plan: FlowPlan, description: string, flat: FlowPlanStep[]) {
  const { starter } = plan;
  // A standalone extraction from quoted material does not need an invented manual parameter.
  const step = plan.steps[0];
  if (starter.kind === "manual" && starter.values?.length === 1 && plan.steps.length === 1 &&
      step?.kind === "step" && step.function.split(":")[0] === aiSteps.extract.id && step.input) {
    const literal = extractLiteral.exec(description)?.[1] ?? /\bextract\b.*?\bfrom\s+["“]([^"”]+)["”]/i.exec(description)?.[1];
    const reference = valueOf([{ variable: "workflow", path: ["input", starter.values[0].name] }]);
    if (literal && !isExpression(literal) && step.input.text === reference) {
      step.input.text = literal;
      delete starter.values;
    }
  }
  if (starter.kind === "schedule") {
    // A seconds field fixed at zero carries no additional timing information in a minute-based scheduler.
    const fields = starter.cron.trim().split(/\s+/);
    const times = [...description.matchAll(/(?:^|[^0-9])(\d{1,2}):(\d{2})(?![0-9:])/g)];
    const exact = times.length === 1 && Number(times[0][1]) === Number(fields[2]) && Number(times[0][2]) === Number(fields[1]);
    starter.cron = chineseSchedule(description) ?? (exact && fields.length === 6 && fields[0] === "0" ? fields.slice(1).join(" ") : starter.cron);
    if (starter.timeZone === "UTC" && !/\b(?:UTC|GMT)\b/i.test(description)) delete starter.timeZone;
    const day = calendarDay(description);
    const lists = flat.filter((step): step is Extract<FlowPlanStep, { kind: "step" }> => step.kind === "step" && step.function.split(":")[0] === "calendar.event.list");
    if (day && lists.length === 1) lists[0].input = { ...lists[0].input, ...dayInputs(day) };
  }
  if (starter.kind !== "event") return;
  if (starter.event === "mail.message.arrived" && !threadSubject.test(description) && !/\b(?:thread|conversation)(?:'s)? subject\b/i.test(description)) {
    for (const step of flat) {
      if (step.kind === "forEach" && /^(?:\$\{\s*)?\$workflow\.input\[0\]\.data\.messages(?:\s*\})?$/.test(step.in)) bindMessage(step.steps, new Set());
    }
  }
  if (starter.event === calendarOccurrenceDue.type) {
    const request = meetingRequest(description);
    if (request.offset) starter.calendarOffset = { ...starter.calendarOffset, ...request.offset };
    // A primary-calendar alias is redundant here. Never remove filters on a particular event or its data.
    if (request.primary && starter.where && Object.keys(starter.where).length === 1 && starter.where.calendar === "primary") {
      delete starter.where;
    }
    if (request.every && starter.calendarOffset && starter.calendarOffset.event === undefined) starter.calendarOffset.event = null;
  }
}
