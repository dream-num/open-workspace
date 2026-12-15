import type { ExecutionContext } from "@open-workspace/core/context";
import { moduleMessages } from "@open-workspace/server-core/localization";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

export const chatMessages = moduleMessages(english, { "zh-CN": chinese });

export async function summaryReason(context: ExecutionContext, id: keyof typeof english) {
  const t = await chatMessages(context);
  return t(id);
}
