import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { KeyRound } from "@open-workspace/client-core/ui/icons";

export const platformTask: AppManifest = {
  id: "platform-task", name: "Workspace Agent task", service: "identity", messages: "identity",
  color: "#1a73e8", icon: KeyRound, account: () => false, Page: lazy(() => import("./PlatformTaskPage")),
};
