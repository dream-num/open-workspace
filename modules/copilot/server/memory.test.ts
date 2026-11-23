import { memoryCopilot } from "./memory.ts";
import { copilotRepositoryContract } from "./testing.ts";

copilotRepositoryContract("memory", () => memoryCopilot());
