import { UniverRemoteBasesPlugin } from "@univerjs-pro/bases/worker";
import { UniverProFormulaEnginePlugin } from "@univerjs-pro/engine-formula";
import { UniverLicensePlugin, WORKER_INIT_LICENSE } from "@univerjs-pro/license";
import { LocaleType, Univer } from "@univerjs/core";
import { UniverRPCWorkerThreadPlugin } from "@univerjs/rpc/worker";
import { license as fallbackLicense } from "./license";

// Base formulas are calculated off the main thread, as in the Univer `all-unit` example.
// Register the configured license first so Pro formula plugins do not auto-register it empty.
const workerLicense = new URLSearchParams(self.location.search).get(WORKER_INIT_LICENSE) || fallbackLicense;
const univer = new Univer({ locale: LocaleType.EN_US });
univer.registerPlugin(UniverLicensePlugin, { license: workerLicense });
univer.registerPlugin(UniverProFormulaEnginePlugin);
univer.registerPlugin(UniverRemoteBasesPlugin);
univer.registerPlugin(UniverRPCWorkerThreadPlugin);
(globalThis as typeof globalThis & { univer: Univer }).univer = univer;
