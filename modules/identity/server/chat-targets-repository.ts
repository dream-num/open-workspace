import type { ChannelWriteProof, TargetAudience, TargetTest } from "@open-workspace/core/chat-platform-targets";
import type { TargetConnection, TargetKind } from "@open-workspace/core/recipient";
import { token } from "@open-workspace/server-core/module";

/**
 * A chat target as it is kept (BRG-001 to BRG-006). What it can do is not kept: it is what the connector declares
 * now, so a connector that stops supporting something stops offering it at once (BRG-003).
 */
/** A challenge belongs to one explicit target and the installation's current read-consent period. */
export interface StoredWriteBinding {
  nonce: string; bot: string; consent: number; createdAt: number; state: "waiting" | "checking" | "ready";
  proof?: ChannelWriteProof;
  marker?: string;
  accepted?: string;
  search?: { cursor: string; candidate?: string };
}
export interface StoredTarget {
  write?: StoredWriteBinding;
  id: string;
  workspace: string;
  platform: string;
  connection: TargetConnection;
  kind: TargetKind;
  /** For an app's target: the installation, by the workspace's id. */
  installation?: string;
  /** For an app's target: the platform's id of the conversation. Never shown to people (BRG-005). */
  conversation?: string;
  /** The company's workspace on the platform, as shown. */
  workspaceName?: string;
  /** The conversation's name, as shown. */
  name: string;
  /** For a webhook: its address and its platform's secrets, each a reference into the secret store. */
  secrets: Record<string, { ref: string }>;
  /** For a webhook: a hash of its platform and address, so that one address is one target of the organization. */
  addressKey?: string;
  audience: TargetAudience;
  tested?: TargetTest;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatTargetRepository {
  list(workspace: string): Promise<StoredTarget[]>;
  get(workspace: string, id: string): Promise<StoredTarget | undefined>;
  /** False when another target of the organization is shown by the same name or has the same address, or the app's conversation is a target already. */
  create(row: StoredTarget, shown: string): Promise<boolean>;
  /** False when another target of the organization is shown by the same name or has the same address. */
  update(row: StoredTarget, shown: string): Promise<boolean>;
  remove(workspace: string, id: string): Promise<boolean>;
  atomically<T>(change: (store: ChatTargetRepository) => Promise<T>): Promise<T>;
}

export const CHAT_TARGET_REPOSITORY = token<ChatTargetRepository>("identity.chat-target-repository", "chat platform targets and who may send to them");
