import { memoryMail } from "./memory.ts";
import { mailRepositoryContract } from "./testing.ts";

/* Mail's store in memory keeps the contract the databases keep (platform/database/src/mail.test.ts). */
mailRepositoryContract("memory", () => memoryMail());
