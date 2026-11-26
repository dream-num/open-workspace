import { AGENT_RUNS } from "@open-workspace/server-core/agent-runs";
import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";

export const platformAgentRunServices = [AGENT_RUNS];
export function registerPlatformAgentRuns(_context: ServerContext, _services: Services, _running: RunningModule) {}
