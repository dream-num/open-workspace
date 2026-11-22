import { memoryRecording } from "./memory.ts";
import { recordingRepositoryContract } from "./testing.ts";

recordingRepositoryContract("memory", () => memoryRecording());
