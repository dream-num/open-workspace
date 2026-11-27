import { subscriptionCapabilities as definitions } from "@open-workspace/core/subscription";
import type { Capability } from "../capabilities.ts";
import { subscriptionReach, type Subscriptions } from "./service.ts";

/*
 * Subscriptions as capabilities (X1): one implementation for the page, programs, agents and flows, each call through
 * the pipeline. The definitions are the core's (platform/core/src/subscription.ts).
 */
type Input = Record<string, never> & { id: string };

export function subscriptionCapabilities(subscriptions: Subscriptions): Capability[] {
  const capability = <I,>(definition: Capability["definition"], run: (input: I, context: Parameters<Capability["run"]>[1]) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });
  return [
    capability<Parameters<Subscriptions["create"]>[1]>(definitions.create, (input, context) => subscriptions.create(context, input)),
    capability<Parameters<Subscriptions["list"]>[1]>(definitions.list, (input, context) => subscriptions.list(context, input)),
    capability<Input>(definitions.get, (input, context) => subscriptions.get(context, input.id)),
    // Where an update or a test sends is the subscription's address, which the input only points at (AGP-031).
    { ...capability<Parameters<Subscriptions["update"]>[1]>(definitions.update, (input, context) => subscriptions.update(context, input)),
      confirmation: async (input, context) => subscriptionReach(await subscriptions.get(context, String(input.id)), typeof input.address === "string" ? input.address : undefined) },
    capability<Input>(definitions.delete, (input, context) => subscriptions.remove(context, input.id)),
    capability<Input>(definitions.rotate, (input, context) => subscriptions.rotate(context, input.id)),
    { ...capability<Input>(definitions.test, (input, context) => subscriptions.test(context, input.id)),
      confirmation: async (input, context) => subscriptionReach(await subscriptions.get(context, String(input.id))) },
    capability<Parameters<Subscriptions["deliveries"]>[1]>(definitions.deliveries, (input, context) => subscriptions.deliveries(context, input)),
    capability<Parameters<Subscriptions["read"]>[1]>(definitions.events, (input, context) => subscriptions.read(context, input)),
  ];
}
