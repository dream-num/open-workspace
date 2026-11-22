import { memoryRtc } from "./memory.ts";
import { rtcRepositoryContract } from "./testing.ts";

rtcRepositoryContract("memory", () => memoryRtc());
