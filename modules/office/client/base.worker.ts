import { UniverRemoteBasesPlugin } from "@univerjs-pro/bases/worker";
import { UniverProFormulaEnginePlugin } from "@univerjs-pro/engine-formula";
import { LocaleType, Univer } from "@univerjs/core";
import { UniverRPCWorkerThreadPlugin } from "@univerjs/rpc/worker";

// Base formulas are calculated off the main thread, as in the Univer `all-unit` example.
const univer = new Univer({ locale: LocaleType.EN_US });
univer.registerPlugin(UniverProFormulaEnginePlugin);
univer.registerPlugin(UniverRemoteBasesPlugin);
univer.registerPlugin(UniverRPCWorkerThreadPlugin);
(globalThis as typeof globalThis & { univer: Univer }).univer = univer;
