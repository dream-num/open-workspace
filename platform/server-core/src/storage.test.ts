import { memoryBlobStores } from "./storage.memory.ts";
import { blobStorageContract } from "./storage.testing.ts";

blobStorageContract("memory", async () => ({ stores: memoryBlobStores() }));
