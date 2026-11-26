import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";
import { AGENT_RUNS } from "./chat-platform-agent-runs-port.ts";

export const platformAgentRunServices = [AGENT_RUNS];
export function registerPlatformAgentRuns(_context: ServerContext, _services: Services, _running: RunningModule) {}
