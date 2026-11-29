import { useEffect, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { deviceTimeZone } from "@open-workspace/client-core/localization";
import type { GuestBookingReceipt, ManagedBooking } from "@open-workspace/calendar-contracts/booking";
import { appointmentTime } from "./format";

export function Receipt({ booking, zone }: { booking: GuestBookingReceipt; zone: string }) {
  const locale = useLocale();
  return <><h2>{booking.title}</h2><p>{appointmentTime(booking, zone, locale, true)}</p></>;
}

export type BookingManagementRequest = (action: "get" | "cancel", reference: string, signal?: AbortSignal) => Promise<ManagedBooking>;

export function BookingManagement({ reference, request, signedIn = false }: { reference: string; request: BookingManagementRequest; signedIn?: boolean }) {
  const t = useT();
  const [booking, setBooking] = useState<ManagedBooking>();
  const [error, setError] = useState<number>();
  const [attempt, retry] = useState(0);
  const [confirming, confirm] = useState(false);
  const [saving, save] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setError(undefined);
    void request("get", reference, controller.signal).then(result => {
      if (!controller.signal.aborted) setBooking(result);
    }, reason => {
      if (!controller.signal.aborted) setError(Number(reason) || 503);
    });
    return () => controller.abort();
  }, [reference, request, attempt]);
  async function cancel() {
    save(true);
    setError(undefined);
    try { setBooking(await request("cancel", reference)); confirm(false); }
    catch (reason) { setBooking(undefined); setError(Number(reason) || 503); }
    finally { save(false); }
  }
  return <section className="cb-panel"><h1>{t(booking?.cancelled ? "calendar.booking.cancelled" : "calendar.booking.manage")}</h1>
    {error && <p role="alert">{t(error === 404 ? (signedIn ? "calendar.booking.verifiedOnly" : "calendar.booking.unavailable") : "calendar.booking.failed")}</p>}
    {booking ? <><Receipt booking={booking} zone={deviceTimeZone()}/>{signedIn && <p>{t("calendar.booking.reference", { reference })}</p>}{!booking.cancelled && <>
      {confirming ? <div className="cb-actions"><button autoFocus disabled={saving} onClick={() => confirm(false)}>{t("calendar.booking.keep")}</button>
        <button disabled={saving} onClick={() => void cancel()}>{t("calendar.booking.confirmCancel")}</button></div>
        : <button onClick={() => confirm(true)}>{t("calendar.booking.cancelAppointment")}</button>}
    </>}</> : error ? (error !== 404 && <button onClick={() => retry(attempt + 1)}>{t("calendar.booking.retry")}</button>) : <p role="status">{t("calendar.booking.loading")}</p>}
  </section>;
}
