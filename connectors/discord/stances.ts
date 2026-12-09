import {
  decodePlatformStanceValue,
  encodeCompactStanceKey,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";

/*
 * BP90 — Discord ActionRow (`type: 1`) + Button (`type: 2`) 4-stance builder & interaction parser (Z.17 E.15).
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildDiscordStanceMessage(prompt: PlatformStanceProposalPrompt): Record<string, unknown> {
  const footer = platformStanceFooter(prompt.deciderName);
  return {
    embeds: [
      {
        title: prompt.question,
        description: `${prompt.optionTitle} (v${prompt.optionVersion})${prompt.optionSummary?.trim() ? `\n${prompt.optionSummary.trim()}` : ""}`,
        footer: { text: footer },
      },
    ],
    components: [
      {
        type: 1, // ActionRow
        components: PLATFORM_STANCE_BUTTONS.map((btn) => ({
          type: 2, // Button
          style: btn.stance === "agree" ? 3 : btn.stance === "disagree" ? 4 : 2,
          label: btn.label,
          custom_id: encodeCompactStanceKey({
            decisionId: prompt.decisionId,
            optionId: prompt.optionId,
            optionVersion: prompt.optionVersion,
            ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
            stance: btn.stance,
          }),
        })),
      },
    ],
  };
}

export function parseDiscordStanceAction(
  payload: unknown,
  botUserId?: string,
  installationOverride?: string,
): PlatformStanceAction | undefined {
  if (!isRecord(payload)) return undefined;
  // Discord Interaction Type 3 = MESSAGE_COMPONENT
  if (payload.type !== undefined && payload.type !== 3) return undefined;

  const data = isRecord(payload.data) ? payload.data : undefined;
  const customId = data?.custom_id;
  const decoded = decodePlatformStanceValue(customId);
  if (!decoded) return undefined;

  const member = isRecord(payload.member) ? payload.member : undefined;
  const memberUser = isRecord(member?.user) ? member.user : undefined;
  const directUser = isRecord(payload.user) ? payload.user : undefined;
  const actorUser = memberUser ?? directUser;
  if (!actorUser || actorUser.bot === true) return undefined;
  const userId = nonEmpty(actorUser.id) ? actorUser.id : undefined;
  if (!userId || (botUserId && userId === botUserId)) return undefined;

  const channelId = nonEmpty(payload.channel_id) ? payload.channel_id : undefined;
  const message = isRecord(payload.message) ? payload.message : undefined;
  const messageId = nonEmpty(message?.id) ? message.id : undefined;
  const guildId = nonEmpty(payload.guild_id) ? payload.guild_id : undefined;
  const applicationId = nonEmpty(payload.application_id) ? payload.application_id : undefined;
  const installation = installationOverride ?? applicationId ?? guildId;

  if (!channelId || !messageId || !installation) return undefined;

  const actionId = `ow_stance_${decoded.stance}`;
  const eventStamp =
    (nonEmpty(payload.token) ? payload.token : undefined) ??
    (nonEmpty(payload.timestamp) ? payload.timestamp : undefined) ??
    "";
  const deliveryId = nonEmpty(payload.id)
    ? `discord_component:${payload.id}`
    : `discord_component:${installation}:${channelId}:${messageId}:${userId}:${actionId}:${eventStamp}`;

  const conditionText =
    decoded.conditionText ??
    (decoded.stance === "agree_with_conditions" ? "Condition to be added in thread" : undefined);
  const questionText =
    decoded.questionText ??
    (decoded.stance === "question" ? "Question to be added in thread" : undefined);

  return {
    installation,
    deliveryId,
    conversation: channelId,
    platformMessageId: messageId,
    // Discord accounts are global across Discord, matching `readDiscord`.
    speaker: { platform: "discord", workspace: "discord", user: userId },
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
