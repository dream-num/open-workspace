import { memoryMeet } from "./memory.ts";
import { meetRepositoryContract } from "./testing.ts";

meetRepositoryContract("memory", () => memoryMeet());
