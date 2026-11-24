import { memoryOffice } from "./memory.ts";
import { officeRepositoryContract } from "./testing.ts";

officeRepositoryContract("memory", () => memoryOffice());
