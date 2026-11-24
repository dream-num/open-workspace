import type { ITimeService } from "@open-workspace/intl/time";
import { token } from "./module.ts";

/*
 * Time as a service (GLB-010): the clock and the rules of the time zones, for the modules that plan by them. A
 * module names it as optional and makes its own from the system's clock when nobody provides one; a deployment or a
 * test that needs another clock, or other rules, provides it once for all of them.
 */
export const TIME = token<ITimeService>("workspace.time", "the clock and the rules of the time zones");
