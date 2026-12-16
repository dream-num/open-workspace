import { MEETING_CODE } from "@open-workspace/core/meeting-code";

/** Only a direct Google Meet URL may use the external meeting treatment. */
export function googleMeeting(url?: string): boolean {
  const code = url?.match(/^https:\/\/meet\.google\.com\/([^/?#]+)\/?(?:[?#]\S*)?$/i)?.[1];
  return !!code && MEETING_CODE.test(code);
}

export function workspaceMeeting(url: string): boolean {
  const hash = url.startsWith("#") ? url : url.startsWith(location.origin + "/#") ? url.slice(location.origin.length + 1) : "";
  return hash.startsWith("#/meet/") && MEETING_CODE.test(hash.slice(7).split("?")[0]);
}
