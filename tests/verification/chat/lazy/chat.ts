import { createClient, EventType, RelationType } from "matrix-js-sdk";

export function getChatSdk() {
  const client = createClient({ baseUrl: location.origin, timelineSupport: true });
  return client.getHomeserverUrl() && EventType.RoomMessage && RelationType.Thread
    ? "Chat SDK ready"
    : "Chat SDK unavailable";
}
