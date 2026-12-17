export const EVENT_RESOURCE_TYPE = "calendar.event";

/** Event-scoped actions for direct invitees. Calendar membership is unchanged. */
export interface GuestPermissions {
  modify: boolean;
  invite: boolean;
  seeList: boolean;
}
