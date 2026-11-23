/** A meeting code in the form used in shared links and on the entry screen. */
export const MEETING_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
export function meetingCodeOf(text: string): string | undefined {
  const tail = text.trim().toLowerCase().split(/[/#?]/).filter(Boolean).pop() ?? "";
  if (MEETING_CODE.test(tail)) return tail;
  if (!/^[a-z]{10}$/.test(tail)) return undefined;
  return `${tail.slice(0, 3)}-${tail.slice(3, 7)}-${tail.slice(7)}`;
}
