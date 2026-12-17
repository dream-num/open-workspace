import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { AgentFaceView } from "./face";
import OrganizationRequestIdentity from "./OrganizationRequestIdentity";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { Assistant, BookOpen } from "@open-workspace/client-core/ui/icons";
import { PanelIdentity, PersonalAgentMark, PersonalIdentity, PersonalRequestIdentity } from "./agent-mark";
import { agentOffered } from "./work-store";

registerMessages("copilot", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Copilot: the workspace's own assistant (C1). Its button sits in every app's header and opens its panel beside the
 * page. The full page opens from that panel or an existing link, without an app tile.
 */
export const copilot: AppManifest = {
  id: "copilot",
  name: "Copilot",
  color: "#0b57d0",
  icon: Assistant,
  Mark: PersonalAgentMark,
  Identity: PersonalIdentity,
  namedLabel: "copilot.askNamed",
  offered: async () => false,
  Page: lazy(() => import("./Page")),
  embeddedPages: { skills: lazy(() => import("./Skills").then((m) => ({ default: m.SkillsPage }))) },
  AgentFace: AgentFaceView,
  AgentIdentityFields: lazy(() => import("./AgentIdentityFields")),
  requestIdentity: request => request.asker.kind === "service" && request.asker.face ? OrganizationRequestIdentity : undefined,
  memberWelcome: lazy(() => import("./MemberIntroduction")),
  personalOnboarding: {
    AgentStep: lazy(() => import("./SetupAgent").then((m) => ({ default: m.AgentIdentityStep }))),
    SkillsStep: lazy(() => import("./SetupAgent").then((m) => ({ default: m.AgentWorkAndSkillsStep }))),
  },
  header: lazy(() => import("./AgentCallHeader")),
  sessionOverlay: lazy(() => import("./VoiceSummon")),
  sidePanel: { label: "Ask Copilot", icon: AgentEntryMark, Identity: PanelIdentity, namedLabel: "copilot.askNamed", Panel: lazy(() => import("./Panel")) },
  title: (_route, _files, t) => t("copilot.pageTitle"),
  // A person's skill is a Drive file of its own kind (WA6): opened from Drive, it is Copilot's skill editor.
  kinds: [{
    id: "skill", label: "Skill", plural: "Skills", title: "Untitled skill", color: "#0b57d0", icon: BookOpen, creatable: false,
    View: lazy(() => import("./SkillFile")),
  }],
};

/**
 * The Agent entry (WA2; WSA-016, WAT-19): the person's autonomous workspace agent under its own name and face,
 * placed in the personal account settings menu (alongside My agents).
 * Offered while proactive mode is on, with its page at `#/agent`. It is Copilot's, so it goes
 * when Copilot is turned off.
 */
export const agent: AppManifest = {
  id: "agent",
  name: "Autonomous tasks",
  namedLabel: "copilot.work.named",
  messages: "copilot",
  service: "copilot",
  color: "#0b57d0",
  icon: Assistant,
  Mark: PersonalAgentMark,
  Identity: PersonalIdentity,
  account: (workspace) => workspace?.role !== "guest",
  requestIdentity: request => request.app?.client.startsWith("agent:") ? PersonalRequestIdentity : undefined,
  Page: lazy(() => import("./AgentPage")),
  offered: () => agentOffered().catch(() => false),
  title: (_route, _files, t) => t("copilot.work.title"),
};
