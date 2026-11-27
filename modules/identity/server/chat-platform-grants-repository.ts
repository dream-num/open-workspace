import type { GrantItem } from "@open-workspace/core/grant";
import type { PlatformSpeaker } from "@open-workspace/core/chat-platform";
import { token } from "@open-workspace/server-core/module";

export interface PlatformGrantRepository {
  bindAddress(hash: string, installation: string): Promise<void>;
  addressInstallation(organization: string, hash: string): Promise<string | undefined>;
  bindLink(organization: string, speaker: PlatformSpeaker, grant: string, item: string): Promise<void>;
  linkedGrant(organization: string, speaker: PlatformSpeaker, client: string): Promise<{ account: string; grant: string; item: string } | undefined>;
  unbindLink(organization: string, speaker: PlatformSpeaker): Promise<string[]>;
  bindDelivery(installation: string, delivery: string, item: string): Promise<void>;
  deliveryItem(installation: string, delivery: string): Promise<(GrantItem & { receiptTask?: string }) | undefined>;
  claimLapseNotice(installation: string, delivery: string): Promise<boolean>;
  /** The person's choice to post the answer their agent kept for them alone (section 11 item 28): kept once, at its
   * time. Answers whether this call made it. */
  choosePost(installation: string, delivery: string, at: number): Promise<boolean>;
  /** Whether the person chose to post the kept answer of this delivery. */
  postChosen(installation: string, delivery: string): Promise<boolean>;
  withTransactionReads<T>(read: () => Promise<T>): Promise<T>;
}
export const PLATFORM_GRANT_REPOSITORY = token<PlatformGrantRepository>("identity.platform-grants-repository", "bindings between chat installations, speakers, deliveries and grants");
