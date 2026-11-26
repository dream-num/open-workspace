/** B starts a run from its stored, signed delivery. The task principal carries the linked person's delegation. */
export const platformAgentRunTask = "identity.platform.agent.run";
export interface PlatformAgentRunTask {
  installationId: string;
  deliveryId: string;
}
export const platformAgentRunTaskSchema = {
  type: "object", additionalProperties: false, required: ["installationId", "deliveryId"],
  properties: { installationId: { type: "string", minLength: 1 }, deliveryId: { type: "string", minLength: 1 } },
};

/** Both the run's state and its answer use the existing bot sender. */
export const platformSendTask = "identity.platform.send";
