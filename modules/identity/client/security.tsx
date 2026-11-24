import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { ShieldCheck } from "@open-workspace/client-core/ui/icons";

import { installProofs } from "./proofs";

// Requests that reach protected files carry this browser's proof, from wherever on the page they are made (EN2).
installProofs();

registerMessages("identity", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * "Signing in and security", in the account menu among the person's own settings (K7): their passkeys, password and
 * second step, after Google Account's Security page. A recovery link ends here, so that the person adds a way in again.
 */
export const accountSecurity: AppManifest = {
  id: "security", service: "identity", name: "Signing in and security", messages: "identity", color: "#1a73e8", icon: ShieldCheck, account: () => true,
  Page: lazy(() => import("./SecurityPage")),
};
