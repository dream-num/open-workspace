import { memoryOrganization } from "./memory.ts";
import { organizationRepositoryContract } from "./testing.ts";

organizationRepositoryContract("memory", (people) => memoryOrganization(people));
