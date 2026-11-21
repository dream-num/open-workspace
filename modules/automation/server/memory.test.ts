import { memoryAutomation } from "./memory.ts";
import { automationRepositoryContract } from "./testing.ts";

automationRepositoryContract("memory", () => memoryAutomation());
