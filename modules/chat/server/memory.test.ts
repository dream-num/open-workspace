import { memoryChat } from "./memory.ts";
import { chatRepositoryContract } from "./testing.ts";

chatRepositoryContract("memory", () => memoryChat());
