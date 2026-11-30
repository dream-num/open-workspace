import type { FlowPlan, FlowPlanStep, FlowTemplate } from "@open-workspace/automation-contracts/ai";

import { englishMeetingWords, type MeetingWords } from "./meeting-words.ts";
import { chineseMeetingWords } from "./meeting-words.zh-CN.ts";

type Template = Omit<FlowTemplate, "definition" | "missing"> & { plan: FlowPlan };
const step = (name: string, fn: string, input: Record<string, unknown>): FlowPlanStep => ({ kind: "step", name, function: fn, input });
const when = (name: string, condition: string, ...steps: FlowPlanStep[]): FlowPlanStep => ({
  kind: "checkIf", name, when: condition, yes: { steps }, otherwise: { steps: [] },
});
const jq = (expression: string) => "${ " + expression + " }";
const summary = jq("$workflow.input[0].data.summary");
const readMinutes = (name: string) => step(name, "minutes.summary.get", { summary });
const currentMinutes = (name: string) => `$context.${name}.state == "ready" and $context.${name}.revision == $workflow.input[0].data.revision and $context.${name}.you.export == true`;
const ready: FlowPlan["starter"] = { kind: "event", event: "minutes.summary.ready", onlyRunnerEvents: true };
const ask = (name: string, message: string) => step(name, "automation.decision.ask", { message: jq(message), requirePerson: true });
const datedActions = '($context.minutes.structuredResult | map(select(.kind == "action" and (.assigneeId == null or .assigneeId == $workflow.input[0].actorid) and (.dueDate // .suggestedDue.date) != null)))';
const dateActions = `(${datedActions} | map(select((.dueDate // .suggestedDue.date) == $item) | .text) | join("\\n"))`;
const personalDrafts = (name: string) => `($context.${name}.mailboxes | map(select(.kind == "personal" and .rights.sendAs == true and .state != "reconnect" and ((.abilities | map(select(.ability == "drafts" and .available == true)) | length) > 0))))`;
const chosen = personalDrafts("accounts") + "[0].address";
const mailText = '($context.minutes.structuredResult | map(select(.kind == "decision" or .kind == "action") | .text) | join("\\n"))';

// The review names the exact private destination and proposed change. After the wait, read the current
// source again as the owner. An edited revision or lost export permission invalidates the offer.
const words = JSON.stringify;
function templates(copy: MeetingWords): Template[] {
  const briefReview = `if ($context.agenda.text | length) < 3500 then ${words(copy.saveAgenda + "\n\n")} + $context.agenda.text else ${words(copy.longAgenda)} end`;
  const actions = `(if (${dateActions} | length) < 3500 then ${dateActions} else ${words(copy.longActions)} end)`;
  const timeReview = `${words(copy.reserve + "\n")} + $context.slot.localStart + " – " + $context.slot.localEnd + " (" + $context.slot.timeZone + ")\\n\\n" + ${actions} + ${words("\n\n" + copy.onlyYou)}`;
  const draft = `(if (${mailText} | length) < 3300 then ${mailText} else ${words(copy.longDraft)} end)`;
  const emailReview = `${words(copy.saveDraft + "\n")} + ${chosen} + ${words("\n\n" + copy.subject + ": " + copy.followup + "\n\n")} + ${draft}`;
  return [
    {
      id: "meeting-preparation", category: "ai", name: "Prepare an agenda for a meeting I organize",
      description: "Put your meeting goal in the Calendar description. When you create a meeting with guests, review its proposed agenda and save the brief in your private Drive.",
      steps: ["You create a Calendar meeting with a goal and guests", "Draft an agenda from its goal and time", "Review the brief and approve saving it in your Drive"],
      plan: { name: "Prepare an agenda for a meeting I organize", starter: { kind: "event", event: "calendar.event.created", onlyRunnerEvents: true }, steps: [
        step("event", "calendar.event.get", { event: jq("$workflow.input[0].data.event") }),
        when("hasGoal", '$context.event.hidden != true and $context.event.createdBy == $workflow.input[0].actorid and ($context.event.attendees | length) > 0 and (($context.event.description // "") | length) > 0',
          step("agenda", "automation.ai.write", {
            instructions: "Use the calendar description as the meeting goal. Write a short private preparation brief in the language of the goal. State the outcome, give a proposed agenda that fits the scheduled time, list preparation questions and decisions needed. Distinguish proposed items from facts. Use only the supplied details and never claim you read attached files.",
            material: jq("{title: $context.event.title, goal: $context.event.description, time: $context.event.time} | tostring"),
          }),
          ask("reviewAgenda", briefReview),
          when("approvedAgenda", "$context.reviewAgenda.approved", step("currentEvent", "calendar.event.get", { event: jq("$context.event.id") }),
            when("sameEvent", "$context.currentEvent.hidden != true and $context.currentEvent.version == $context.event.version",
              step("brief", "office.document.create", { kind: "doc", name: jq(words(copy.brief + ": ") + " + $context.event.title"),
                text: jq(`$context.agenda.text + ${words("\n\n" + copy.source + ": ")} + "\\($context.event.title) [\\($context.event.id)]\\n/#/calendar/day/\\($context.event.time.start | split("T") | first)"`) }),
            ),
          ),
        ),
      ] },
    },
    {
      id: "meeting-followup-calendar", category: "files", name: "Review calendar time for my meeting actions",
      description: "For a dated action in your private minutes, review the first free 30-minute block in your working hours on that day. Approving adds it to your own calendar without inviting anyone.",
      steps: ["Your private minutes are ready", "Review the action, date and proposed time", "Approve to reserve a private block on your calendar"],
      plan: { name: "Review calendar time for my meeting actions", starter: ready, steps: [
        readMinutes("minutes"),
        when("ready", currentMinutes("minutes"), { kind: "forEach", name: "actions", in: jq(datedActions + " | map(.dueDate // .suggestedDue.date) | unique"), steps: [
          step("slot", "calendar.scheduling.personal", { date: jq("$item"), durationMinutes: 30 }),
          { kind: "checkIf", name: "offered", when: '$context.slot.state == "suggested"', yes: { steps: [
            ask("reviewTime", timeReview),
            when("approvedTime", "$context.reviewTime.approved", readMinutes("latest"),
              when("sameMinutes", currentMinutes("latest"),
                step("reserve", "calendar.scheduling.reserve", {
                  title: copy.followup, description: jq(dateActions), start: jq("$context.slot.start"), end: jq("$context.slot.end"),
                }),
                when("timeChanged", '$context.reserve.state == "unavailable"',
                  ask("chooseAnotherTime", `${words(copy.timeChanged + "\n")} + $item + "\\n" + ${actions}`)),
              ),
            ),
          ] }, otherwise: { steps: [
            ask("scheduleManually", `${words(copy.noOpening + "\n")} + $item + "\\n" + ${actions}`),
          ] } },
        ] }),
      ] },
    },
    {
      id: "meeting-followup-mail", category: "files", name: "Review a follow-up email from my meeting",
      description: "Review the decisions and actions from your private minutes. Approving saves the displayed text in your personal mailbox as a draft with no recipients.",
      steps: ["Your private minutes are ready", "Review the email text and destination mailbox", "Approve to save a draft in Mail"],
      plan: { name: "Review a follow-up email from my meeting", starter: ready, steps: [
        readMinutes("minutes"),
        when("hasActions", currentMinutes("minutes") + " and (" + mailText + " | length) > 0",
          step("accounts", "mail.mailbox.list", {}),
          when("hasMailbox", `(${personalDrafts("accounts")} | length) > 0`,
            ask("reviewMail", emailReview),
            when("approvedMail", "$context.reviewMail.approved", readMinutes("latest"), step("currentAccounts", "mail.mailbox.list", {}),
              when("canSave", currentMinutes("latest") + ` and ((${personalDrafts("currentAccounts")} | map(.address)) | contains([${chosen}]))`,
                step("saveDraft", "mail.draft.save", { mailbox: jq(chosen), to: [], subject: copy.followup, text: jq(mailText) }),
              ),
            ),
          ),
        ),
      ] },
    },
    {
      id: "meeting-report-delivery", category: "organization", name: "Review delivery of a meeting report",
      description: "Choose a shared report, the organization’s sending address and one recipient. The appointed reviewer sees the proposed email before it is sent.",
      steps: ["Choose the report and recipient", "Read the report as the organization agent", "Ask the current reviewer before sending"],
      plan: { name: "Review delivery of a meeting report", starter: { kind: "manual", values: [
        { name: "report", type: "string", description: copy.reportLink, required: true },
        { name: "sender", type: "string", description: copy.reportSender, required: true },
        { name: "recipient", type: "string", description: copy.reportRecipient, required: true },
        { name: "subject", type: "string", description: copy.reportSubject, required: true },
      ] }, steps: [
        step("report", "office.doc.read", { id: jq('$workflow.input.report | split("?") | first | split("/") | last'),
          expectedDigest: jq('$workflow.input.report | split("?review=") | if length == 2 then last else "" end') }),
        step("send", "mail.message.send", { mailbox: jq("$workflow.input.sender"), to: jq("[$workflow.input.recipient]"),
          subject: jq("$workflow.input.subject"), text: jq("$context.report") }),
      ] },
    },
  ];
}

export const meetingTemplates = templates(englishMeetingWords);
export const chineseMeetingPlans = new Map(templates(chineseMeetingWords).map(template => [template.id, template.plan]));
