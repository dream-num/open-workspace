import { globalServiceUrl, teamsServiceUrl } from "./hosts.ts";

/**
 * A reply goes to the service address of the activity it answers (Microsoft: "For any reply to messages, use
 * serviceURL from the incoming request"), and the interface carries a conversation and nothing else. So the
 * conversation a mention names is the conversation's own address on that service,
 * `https://smba.trafficmanager.net/amer/v3/conversations/<id>`, and every request is built from it after its host is
 * checked again. A bare conversation id, as an administrator may give for a schedule, is on the global address.
 */
export function teamsConversation(serviceUrl: string, id: string): string {
  return serviceUrl + "v3/conversations/" + encodeURIComponent(id);
}

export interface ConversationAt { service: string; id: string }

/** The service address and the conversation's id, or nothing when the address is not Microsoft's. */
export function conversationAt(reference: string): ConversationAt | undefined {
  if (!reference.trim()) return undefined;
  if (!/^https?:/i.test(reference)) return { service: globalServiceUrl, id: reference };
  const url = URL.parse(reference);
  const match = url?.pathname.match(/^((?:\/[A-Za-z0-9-]+)*)\/v3\/conversations\/([^/]+)$/);
  if (!url || !match) return undefined;
  const service = teamsServiceUrl(url.origin + match[1] + "/" + url.search + url.hash);
  if (!service) return undefined;
  try {
    const id = decodeURIComponent(match[2]);
    return id ? { service, id } : undefined;
  } catch {
    return undefined;
  }
}
