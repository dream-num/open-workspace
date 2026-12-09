import {
  decodePlatformStanceValue,
  encodePlatformStanceValue,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformReplyTarget,
  type PlatformRequest,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";
import { slackOrigin } from "./requests.ts";

/*
 * BP90 — Slack Block Kit 4-stance proposal builder & interaction callback parser (Z.17 E.15, DEC-AT-114).
 *
 * Every posted proposal carries:
 *   - 4 interactive Block Kit buttons (`agree`, `disagree`, `agree_with_conditions`, `question`)
 *   - Explicit non-voting footer: `"Stances inform the decision; [decider] decides"`
 * Emoji reactions NEVER parse as stances.
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildSlackStanceBlocks(prompt: PlatformStanceProposalPrompt): Record<string, unknown>[] {
  const footer = platformStanceFooter(prompt.deciderName);
  const summaryLine = prompt.optionSummary?.trim() ? `\n${prompt.optionSummary.trim()}` : "";
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Decision proposal:* ${prompt.question}\n*Option:* ${prompt.optionTitle} (v${prompt.optionVersion})${summaryLine}`,
      },
    },
    {
      type: "actions",
      block_id: "ow_stance",
      elements: PLATFORM_STANCE_BUTTONS.map((btn) => ({
        type: "button",
        action_id: btn.actionId,
        text: { type: "plain_text", text: btn.label },
        value: encodePlatformStanceValue({
          decisionId: prompt.decisionId,
          optionId: prompt.optionId,
          optionVersion: prompt.optionVersion,
          ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
          stance: btn.stance,
        }),
      })),
    },
    {
      type: "context",
      elements: [{ type: "plain_text", text: footer }],
    },
  ];
}

export function slackStanceProposalRequest(
  target: PlatformReplyTarget,
  prompt: PlatformStanceProposalPrompt,
): PlatformRequest {
  if (target.directMessage) return { kind: "unsupported", feature: "directMessages" };
  const footer = platformStanceFooter(prompt.deciderName);
  return {
    kind: "request",
    method: "POST",
    url: `${slackOrigin}/api/chat.postMessage`,
    authorization: "bearer",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      channel: target.conversation,
      ...(target.thread ? { thread_ts: target.thread } : {}),
      text: `${prompt.question} — ${prompt.optionTitle} (v${prompt.optionVersion}). ${footer}`,
      blocks: buildSlackStanceBlocks(prompt),
      unfurl_links: false,
      unfurl_media: false,
    }),
  };
}

export function parseSlackStanceAction(payload: unknown, botUserId?: string): PlatformStanceAction | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions") return undefined;
  const team = isRecord(payload.team) ? payload.team : undefined;
  const user = isRecord(payload.user) ? payload.user : undefined;
  const channel = isRecord(payload.channel) ? payload.channel : undefined;
  const msg = isRecord(payload.message) ? payload.message : undefined;
  if (payload.is_ext_shared_channel === true || channel?.is_ext_shared === true) return undefined;

  const installation = team?.id;
  const userTeam = user?.team_id === undefined ? installation : user.team_id;
  if (!nonEmpty(installation) || !nonEmpty(userTeam) || userTeam !== installation) return undefined;
  if (!user || !nonEmpty(user.id) || (botUserId && user.id === botUserId)) return undefined;
  if (!channel || !nonEmpty(channel.id) || !msg || !nonEmpty(msg.ts)) return undefined;

  const actions = Array.isArray(payload.actions) ? payload.actions.filter(isRecord) : [];
  const stanceAction = actions.find(
    (a) =>
      a.block_id === "ow_stance" ||
      (typeof a.action_id === "string" && a.action_id.startsWith("ow_stance_")),
  );
  if (!stanceAction) return undefined;

  const decoded = decodePlatformStanceValue(stanceAction.value);
  if (!decoded) return undefined;

  const actionId = nonEmpty(stanceAction.action_id) ? stanceAction.action_id : `ow_stance_${decoded.stance}`;
  const actionTs = nonEmpty(stanceAction.action_ts) ? stanceAction.action_ts : "";
  const deliveryId = nonEmpty(payload.trigger_id)
    ? `block_actions:${payload.trigger_id}`
    : `block_actions:${installation}:${channel.id}:${msg.ts}:${user.id}:${actionId}:${actionTs}`;

  // Optional inline condition/question text supplied from Slack modal/state input when present.
  // When a person clicks the one-action button directly without a modal input, attach a clean default note
  // so `decisions.stance.set` records the stance rather than dropping the click with 400.
  let conditionText = decoded.conditionText;
  let questionText = decoded.questionText;
  if (isRecord(payload.state) && isRecord(payload.state.values)) {
    const condBlock = payload.state.values.ow_stance_condition;
    if (isRecord(condBlock) && isRecord(condBlock.ow_stance_condition_input) && nonEmpty(condBlock.ow_stance_condition_input.value)) {
      conditionText = condBlock.ow_stance_condition_input.value.trim();
    }
    const qBlock = payload.state.values.ow_stance_question;
    if (isRecord(qBlock) && isRecord(qBlock.ow_stance_question_input) && nonEmpty(qBlock.ow_stance_question_input.value)) {
      questionText = qBlock.ow_stance_question_input.value.trim();
    }
  }
  if (decoded.stance === "agree_with_conditions" && !conditionText) {
    conditionText = "Condition to be added in thread";
  }
  if (decoded.stance === "question" && !questionText) {
    questionText = "Question to be added in thread";
  }

  return {
    installation,
    deliveryId,
    conversation: channel.id,
    platformMessageId: msg.ts,
    speaker: { platform: "slack", workspace: userTeam, user: user.id },
    decisionId: decoded.decisionId,
    optionId: decoded.optionId,
    optionVersion: decoded.optionVersion,
    ...(decoded.proposalId ? { proposalId: decoded.proposalId } : {}),
    stance: decoded.stance,
    ...(conditionText ? { conditionText } : {}),
    ...(questionText ? { questionText } : {}),
    rawActionId: actionId,
  };
}
