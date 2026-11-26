/** One task per verified (installationId, deliveryId). Its principal carries the speaker's delegation to the bot. */
export const platformAgentRunTask = "identity.platform.agent.run";
export interface PlatformAgentRunTask {
  installationId: string;
  deliveryId: string;
}
export const platformAgentRunTaskSchema = {
  type: "object", additionalProperties: false, required: ["installationId", "deliveryId"],
  properties: {
    installationId: { type: "string", minLength: 1, description: "The local installation id from the mention event subject." },
    deliveryId: { type: "string", minLength: 1, description: "The signed delivery id within that installation. Retries identify the same task and its original reply thread." },
  },
};

/** Deliver progress and answers to the stored conversation and thread. A no_model refusal goes only to the speaker. */
export const platformSendTask = "identity.platform.send";
