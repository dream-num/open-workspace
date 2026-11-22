import { memoryMail } from "./memory.ts";
import { mailRepositoryContract } from "./testing.ts";

mailRepositoryContract("memory", () => memoryMail());
