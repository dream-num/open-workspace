import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { deviceTimeZone } from "@open-workspace/client-core/localization";
import { Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Check, Users, Video, X } from "@open-workspace/client-core/ui/icons";
import type { GuestBookingReceipt, ManagedBooking, PrivateBooking } from "@open-workspace/calendar-contracts/booking";
import { bookingSummary, bookingZone } from "./format";

function AppointmentCard({ booking, zone, cancelled }: { booking: GuestBookingReceipt; zone: string; cancelled?: boolean }) {
  const locale = useLocale();
  const start = new Date(booking.start);
  return <div className="cb-appointment">
    <div aria-hidden>{start.toLocaleDateString(locale, { timeZone: zone, day: "numeric" })}
      <small>{start.toLocaleDateString(locale, { timeZone: zone, month: "short" })}</small></div>
    <div><h2>{cancelled ? <s>{booking.title}</s> : booking.title}</h2>
      {bookingSummary(booking, zone, locale)}
      <div>{bookingZone(zone, locale, booking.start)}</div>
    </div>
  </div>;
}

export function BookingConfirmation({ booking, zone, email, close }: {
  booking: GuestBookingReceipt; zone: string; email: string; close: () => void;
}) {
  const t = useT();
  return <Modal className="cb-receipt" labelledBy="cb-confirmed" onClose={close}>
    <div className="cb-mark"><Check size={48}/></div>
    <h1 id="cb-confirmed">{t("calendar.booking.confirmed")}</h1>
    <div>{t("calendar.booking.sentTo")}<br/>{email}</div>
    <AppointmentCard booking={booking} zone={zone}/>
    <div>{t("calendar.booking.change")}<br/>{t("calendar.booking.mailLink")}</div>
    <div className="cb-actions"><Button onClick={close}>{t("calendar.close")}</Button></div>
  </Modal>;
}

export type BookingManagementRequest = (action: "get" | "cancel", reference: string, signal?: AbortSignal) => Promise<ManagedBooking>;

export function BookingManagement({ reference, request, signedIn = false, background }: {
  reference: string; request: BookingManagementRequest; signedIn?: boolean; background?: (id: string) => ReactNode;
}) {
  const t = useT();
  const [booking, setBooking] = useState<ManagedBooking | PrivateBooking>();
  const [error, setError] = useState<number>();
  const [attempt, retry] = useState(0);
  const [confirming, confirm] = useState(false);
  const [saving, save] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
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
    try {
      const result = await request("cancel", reference);
      setBooking(current => current && "publicId" in current ? { ...result, publicId: current.publicId } : result);
      confirm(false);
    } catch (reason) { setBooking(undefined); confirm(false); setError(Number(reason) || 503); }
    finally { save(false); }
  }
  if (!booking) return <section className="cb-panel"><h1>{t("calendar.booking.manage")}</h1>
    {error ? <><p role="alert">{t(error === 404 ? (signedIn ? "calendar.booking.verifiedOnly" : "calendar.booking.unavailable") : "calendar.booking.failed")}</p>
      {error !== 404 && <Button onClick={() => retry(attempt + 1)}>{t("calendar.booking.retry")}</Button>}</>
      : <LoadingBar label={t("calendar.booking.loading")}/>}
  </section>;
  const guest = "publicId" in booking ? booking : undefined;
  const close = () => { if (!saving) location.replace(guest ? "#/bookings/" + guest.publicId : "#/calendar"); };
  return <>
    {guest && background?.(guest.publicId)}
    <Modal key={String(booking.cancelled)} className="cb-receipt" labelledBy="cb-managed" onClose={close} focus={booking.cancelled ? undefined : cancelButton}>
      {booking.cancelled && <div className="cb-mark cb-cross"><X size={48}/></div>}
      <h1 id="cb-managed">{t(booking.cancelled ? "calendar.booking.cancelled" : "calendar.booking.manage")}</h1>
      {signedIn && <div>{t("calendar.booking.reference", { reference })}</div>}
      <AppointmentCard booking={booking} zone={deviceTimeZone()} cancelled={booking.cancelled}/>
      {!booking.cancelled && <>
        {guest && <div className="cb-booked-by"><Users size={20}/><div><h2>{t("calendar.booking.by")}</h2>
          <PersonChip name={guest.name} email={guest.email}/><br/>{guest.email}
          {guest.meetingCode && <a href={`/#/meet/${encodeURIComponent(guest.meetingCode)}`} rel="noreferrer"><Video size={18}/>{t("calendar.booking.join")}</a>}
        </div></div>}
        <div>{t("calendar.booking.change")}<br/>
          <Button ref={cancelButton} onClick={() => confirm(true)}>{t("calendar.booking.cancelAppointment")}</Button>
        </div>
      </>}
      <div className="cb-actions"><Button onClick={close}>{t(guest && booking.cancelled ? "calendar.booking.rebook" : "calendar.close")}</Button></div>
      {confirming && <Modal className="cb-cancel" labelledBy="cb-question" focus={keep} onClose={() => { if (!saving) confirm(false); }}>
        <h2 id="cb-question">{t("calendar.booking.cancelQuestion")}</h2>
        <div className="cb-actions"><Button ref={keep} disabled={saving} onClick={() => confirm(false)}>{t("calendar.booking.keep")}</Button>
          <Button disabled={saving} onClick={() => void cancel()}>{t("calendar.booking.confirmCancel")}</Button></div>
      </Modal>}
    </Modal>
  </>;
}
