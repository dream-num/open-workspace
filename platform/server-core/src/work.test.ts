import { memoryAudit } from "./audit.ts";
import { memoryIdempotency } from "./idempotency.ts";
import { auditContract, idempotencyContract } from "./work.testing.ts";

auditContract("memory", () => memoryAudit());
idempotencyContract("memory", () => memoryIdempotency());
