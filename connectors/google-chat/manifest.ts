import { privateSpaceScopes } from "./hosts.ts";
import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

const description = "Your own Workspace Agent";

/**
 * What an administrator sets up in the company's Google Cloud project (AGP-091), by "Configure the Google Chat API":
 * the Chat API enabled, its configuration for a Chat app that is not a Google Workspace add-on, with the request
 * address as its HTTP endpoint and the project number as its authentication audience, and a service account with a
 * JSON key, which the app sends as. Where each credential is read, by the console's names.
 */
export function googleChatManifest({ appName, requestUrl, privateChannelMessages }: PlatformManifestOptions) {
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (requestUrl !== undefined && (!url || url.protocol !== "https:" || url.username || url.password || url.hash)) {
    throw new Error("The Google Chat HTTP endpoint must be HTTPS and contain no credentials or fragment.");
  }
  return {
    googleCloud: {
      console: "https://console.cloud.google.com",
      api: "Google Chat API",
      chatApiConfiguration: {
        buildAsWorkspaceAddOn: false,
        // The console takes up to 25 characters for the name and 40 for the description.
        appName: appName.slice(0, 25), avatarUrl: "Optional: an HTTPS address of a square PNG or JPEG image", description,
        // New apps read text as Markdown by default; every request also says Chat's syntax, which overrides it.
        markupSyntax: "Chat",
        interactiveFeatures: true,
        functionality: ["Join spaces and group conversations"],
        connection: { ...(url ? { httpEndpointUrl: url.href } : {}), authenticationAudience: "Project Number" },
        visibility: "Specific people and groups in your domain",
      },
      serviceAccount: { roles: [], key: "JSON" },
      ...(privateChannelMessages && { privateSpaceSource: { requiredAdminApprovedScopes: privateSpaceScopes, method: "spaces.spaceEvents.list", membership: "Add the app to the named private space and pair it with one OWS space." } }),
    },
    credentials: {
      projectNumber: "Project number (IAM & Admin › Settings)",
      serviceAccountEmail: "Service account email",
      privateKey: "Service account key (the JSON key file, or its private_key)",
      customerId: "Customer ID (Admin console › Account › Account settings)",
      domainId: "Google Workspace domain ID (the domainId Google Chat gives the company's people)",
    },
  };
}
