/** The queue stores the verified delivery reference. The worker builds the server-core AgentRunRequest at execution and passes the linked person's delegated context separately. */
export const platformAgentRunTask = "identity.platform.agent.run";
export interface PlatformAgentRunTask {
  installationId: string;
  deliveryId: string;
}
export const platformAgentRunTaskSchema = {
  type: "object", additionalProperties: false, required: ["installationId", "deliveryId"],
  properties: {
    installationId: { type: "string", minLength: 1, description: "The local installation id from the mention event subject." },
    deliveryId: { type: "string", minLength: 1, description: "The signed delivery id within that installation." },
  },
};

/** Both the run's state and its answer use the existing bot sender. */
export const platformSendTask = "identity.platform.send";
