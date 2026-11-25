import type { useT } from "@open-workspace/client-core/i18n";
import type { DeliveryRecord } from "@open-workspace/mail-contracts";

/* What Web Mail and Admin › Apps › Mail say of one recipient's delivery beside its state (E4). */

/**
 * When a recipient's record last changed, with what more is known (MAIL-030, MAIL-031): how many answers the
 * workspace saw, and from the mail server's queue how many times it tried, when it tries next and who answered.
 */
export function deliveryDetail(t: ReturnType<typeof useT>, record: DeliveryRecord, when: (time: number) => string) {
  return [
    when(record.at),
    record.attempts > 1 ? t("mail.read.answers", { count: record.attempts }) : "",
    record.tries ? t("mail.read.tries", { count: record.tries }) : "",
    record.nextAt ? t("mail.read.nextTry", { time: when(record.nextAt) }) : "",
    record.host && record.status !== "delivered" ? t("mail.read.answeredBy", { host: record.host }) : "",
  ].filter(Boolean).join(" · ");
}
