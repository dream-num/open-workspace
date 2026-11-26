import type { PlatformSpeaker } from "@open-workspace/core/chat-platform";
import { token } from "@open-workspace/server-core/module";

export interface PlatformGrantRepository {
  bindAddress(hash: string, installation: string): Promise<void>;
  addressInstallation(organization: string, hash: string): Promise<string | undefined>;
  bindLink(organization: string, speaker: PlatformSpeaker, grant: string): Promise<void>;
  linkedGrant(organization: string, speaker: PlatformSpeaker, client: string): Promise<{ account: string; grant: string } | undefined>;
  unbindLink(organization: string, speaker: PlatformSpeaker): Promise<string[]>;
  bindDelivery(installation: string, delivery: string, grant: string): Promise<void>;
  deliveryGrant(installation: string, delivery: string): Promise<string | undefined>;
  withTransactionReads<T>(read: () => Promise<T>): Promise<T>;
}
export const PLATFORM_GRANT_REPOSITORY = token<PlatformGrantRepository>("identity.platform-grants-repository", "bindings between chat installations, speakers, deliveries and grants");
